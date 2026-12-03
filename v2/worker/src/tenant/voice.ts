import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { TenantState } from "./runtime.ts";
import { DoSqlite } from "../effect/do-sqlite.ts";

// ---- Voice Calls Index & ElevenLabs Provisioning Index ----

export function ensureVoiceTables(runtime: TenantState): void {
  if (runtime.voiceSchemaReady) return;
  runtime.runSync(createVoiceTables());
  runtime.voiceSchemaReady = true;
}

const createVoiceTables = Effect.fn("TenantVoice.createTables")(function*() {
  const db = yield* DoSqlite;
  yield* db.exec(`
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
});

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

export async function listVoiceCallIds(runtime: TenantState, input: { state?: "live" | "ended" | null; limit: number }): Promise<string[]> {
  ensureVoiceTables(runtime);
  return runtime.runSync(readVoiceCallIds(input.state, Math.max(1, Math.min(100, Math.trunc(input.limit || 50)))));
}

const VoiceCallIdRow = Schema.Struct({ id: Schema.String });
const readVoiceCallIds = Effect.fn("TenantVoice.readCallIds")(function*(state: "live" | "ended" | null | undefined, limit: number) {
  const db = yield* DoSqlite;
  const where = state === "ended" ? "WHERE state = 'ended'" : state === "live" ? "WHERE state != 'ended'" : "";
  const rows = yield* db.queryDecoded(VoiceCallIdRow,
    `SELECT id FROM voice_calls ${where} ORDER BY created_at DESC, id DESC LIMIT ?1`, limit,
  );
  return rows.map((r) => r.id);
});

const ElevenLabsWebhookRow = Schema.Struct({ webhook_id: Schema.String, sealed_secret: Schema.String });
const readElevenLabsWebhook = Effect.fn("TenantVoice.readElevenLabsWebhook")(function*(keyHash: string) {
  const db = yield* DoSqlite;
  const [row] = yield* db.queryDecoded(ElevenLabsWebhookRow,
    `SELECT webhook_id, sealed_secret FROM elevenlabs_call_webhooks WHERE key_hash = ?1 LIMIT 1`, keyHash,
  );
  return row ? { webhookId: row.webhook_id, sealedSecret: row.sealed_secret } : null;
});

export async function getElevenLabsWebhook(runtime: TenantState, keyHash: string): Promise<{ webhookId: string; sealedSecret: string } | null> {
  ensureVoiceTables(runtime);
  return runtime.runSync(readElevenLabsWebhook(keyHash));
}

export async function putElevenLabsWebhook(runtime: TenantState, input: {
  keyHash: string;
  webhookId: string;
  sealedSecret: string;
}): Promise<{ webhookId: string; sealedSecret: string }> {
  ensureVoiceTables(runtime);
  return runtime.transactionSync(() => {
    const existing = runtime.runSync(readElevenLabsWebhook(input.keyHash));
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

export async function findElevenLabsAgent(runtime: TenantState, input: {
  keyHash: string;
  model: string;
  personaHash: string;
}): Promise<{ agentId: string; sealedToolSecret: string } | null> {
  ensureVoiceTables(runtime);
  const row = runtime.sql
    .exec<{ agent_id: string; sealed_tool_secret: string }>(
      `SELECT agent_id, sealed_tool_secret FROM elevenlabs_call_agents
       WHERE key_hash = ?1 AND model = ?2 AND persona_hash = ?3 LIMIT 1`,
      input.keyHash,
      input.model,
      input.personaHash,
    )
    .toArray()[0];
  if (!row) return null;
  runtime.sql.exec(
    `UPDATE elevenlabs_call_agents SET last_used_at = ?2 WHERE agent_id = ?1`,
    row.agent_id,
    runtime.now(),
  );
  return { agentId: row.agent_id, sealedToolSecret: row.sealed_tool_secret };
}

export async function putElevenLabsAgent(runtime: TenantState, input: {
  keyHash: string;
  model: string;
  personaHash: string;
  agentId: string;
  sealedToolSecret: string;
}): Promise<{ agentId: string; sealedToolSecret: string }> {
  ensureVoiceTables(runtime);
  return runtime.transactionSync(() => {
    const existing = runtime.sql
      .exec<{ agent_id: string; sealed_tool_secret: string }>(
        `SELECT agent_id, sealed_tool_secret FROM elevenlabs_call_agents
         WHERE key_hash = ?1 AND model = ?2 AND persona_hash = ?3 LIMIT 1`,
        input.keyHash,
        input.model,
        input.personaHash,
      )
      .toArray()[0];
    if (existing) return { agentId: existing.agent_id, sealedToolSecret: existing.sealed_tool_secret };
    const now = runtime.now();
    runtime.sql.exec(
      `INSERT INTO elevenlabs_call_agents (agent_id, key_hash, model, persona_hash, sealed_tool_secret, created_at, last_used_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)`,
      input.agentId,
      input.keyHash,
      input.model,
      input.personaHash,
      input.sealedToolSecret,
      now,
    );
    return { agentId: input.agentId, sealedToolSecret: input.sealedToolSecret };
  });
}

export async function getElevenLabsAgentById(runtime: TenantState, agentId: string): Promise<{ keyHash: string; sealedToolSecret: string } | null> {
  ensureVoiceTables(runtime);
  const row = runtime.sql
    .exec<{ key_hash: string; sealed_tool_secret: string }>(
      `SELECT key_hash, sealed_tool_secret FROM elevenlabs_call_agents WHERE agent_id = ?1 LIMIT 1`,
      agentId,
    )
    .toArray()[0];
  return row ? { keyHash: row.key_hash, sealedToolSecret: row.sealed_tool_secret } : null;
}

export async function deleteElevenLabsAgent(runtime: TenantState, agentId: string): Promise<boolean> {
  ensureVoiceTables(runtime);
  const existing = runtime.sql
    .exec<{ agent_id: string }>(`SELECT agent_id FROM elevenlabs_call_agents WHERE agent_id = ?1 LIMIT 1`, agentId)
    .toArray();
  if (existing.length === 0) return false;
  runtime.sql.exec(`DELETE FROM elevenlabs_call_agents WHERE agent_id = ?1`, agentId);
  return true;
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
  const agents = runtime.sql
    .exec<{
      agent_id: string;
      key_hash: string;
      model: string;
      persona_hash: string;
      created_at: number;
      last_used_at: number;
    }>(
      `SELECT agent_id, key_hash, model, persona_hash, created_at, last_used_at
       FROM elevenlabs_call_agents
       ORDER BY last_used_at DESC
       LIMIT 100`,
    )
    .toArray()
    .map((r) => ({
      agentId: r.agent_id,
      keyHash: r.key_hash,
      model: r.model,
      personaHash: r.persona_hash,
      createdAt: Number(r.created_at),
      lastUsedAt: Number(r.last_used_at),
    }));
  const webhooks = runtime.sql
    .exec<{ key_hash: string; webhook_id: string; created_at: number }>(
      `SELECT key_hash, webhook_id, created_at FROM elevenlabs_call_webhooks ORDER BY created_at DESC LIMIT 50`,
    )
    .toArray()
    .map((r) => ({
      keyHash: r.key_hash,
      webhookId: r.webhook_id,
      createdAt: Number(r.created_at),
    }));
  return { agents, webhooks };
}

export async function clearElevenLabsCache(runtime: TenantState, filter?: {
  agentId?: string;
  model?: string;
  includeWebhooks?: boolean;
}): Promise<{ deletedAgents: number; deletedWebhooks: number }> {
  ensureVoiceTables(runtime);
  return runtime.transactionSync(() => {
    let deletedAgents = 0;
    if (filter?.agentId) {
      const count = runtime.sql
        .exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM elevenlabs_call_agents WHERE agent_id = ?1`, filter.agentId)
        .one().cnt;
      runtime.sql.exec(`DELETE FROM elevenlabs_call_agents WHERE agent_id = ?1`, filter.agentId);
      deletedAgents = Number(count ?? 0);
    } else if (filter?.model) {
      const count = runtime.sql
        .exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM elevenlabs_call_agents WHERE model = ?1`, filter.model)
        .one().cnt;
      runtime.sql.exec(`DELETE FROM elevenlabs_call_agents WHERE model = ?1`, filter.model);
      deletedAgents = Number(count ?? 0);
    } else {
      const count = runtime.sql
        .exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM elevenlabs_call_agents`)
        .one().cnt;
      runtime.sql.exec(`DELETE FROM elevenlabs_call_agents`);
      deletedAgents = Number(count ?? 0);
    }
    let deletedWebhooks = 0;
    if (filter?.includeWebhooks) {
      const count = runtime.sql
        .exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM elevenlabs_call_webhooks`)
        .one().cnt;
      runtime.sql.exec(`DELETE FROM elevenlabs_call_webhooks`);
      deletedWebhooks = Number(count ?? 0);
    }
    return { deletedAgents, deletedWebhooks };
  });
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
  const row = liveOnly
    ? runtime.sql
        .exec<{ call_id: string; tenant_id: string; state: string }>(
          `SELECT call_id, tenant_id, state FROM elevenlabs_conversations WHERE provider_call = ?1 AND state = 'live' LIMIT 1`,
          providerCall,
        )
        .toArray()[0]
    : runtime.sql
        .exec<{ call_id: string; tenant_id: string; state: string }>(
          `SELECT call_id, tenant_id, state FROM elevenlabs_conversations WHERE provider_call = ?1 LIMIT 1`,
          providerCall,
        )
        .toArray()[0];
  return row ? { callId: row.call_id, tenantId: row.tenant_id, state: row.state } : null;
}
