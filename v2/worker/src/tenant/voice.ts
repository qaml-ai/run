// TenantDO voice calls and the ElevenLabs cache.
// Moved verbatim from the TenantDO class: each function takes the instance as `t` (see ./context.ts).
import type { Tenant } from "./context.ts";

// ---- Voice Calls Index & ElevenLabs Provisioning Index ----

export function ensureVoiceTables(t: Tenant): void {
  if (t.voiceSchemaReady) return;
  t.ctx.storage.sql.exec(`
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
  t.voiceSchemaReady = true;
}

export async function reserveVoiceCall(t: Tenant, input: {
    id: string;
    agentId: string;
    provider: string;
    limit: number;
  }): Promise<{ ok: true } | { ok: false; liveCount: number }> {
  t.ensureVoiceTables();
  return t.ctx.storage.transactionSync(() => {
    const live = t.ctx.storage.sql
      .exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM voice_calls WHERE state != 'ended'`)
      .one();
    const liveCount = Number(live.cnt ?? 0);
    if (liveCount >= input.limit) {
      return { ok: false as const, liveCount };
    }
    const now = Date.now();
    t.ctx.storage.sql.exec(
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

export async function updateVoiceCallIndex(t: Tenant, input: {
    id: string;
    state: string;
    providerCall?: string | null;
  }): Promise<void> {
  t.ensureVoiceTables();
  t.ctx.storage.sql.exec(
    `UPDATE voice_calls
       SET state = ?2,
           provider_call = COALESCE(?3, provider_call),
           updated_at = ?4
       WHERE id = ?1`,
    input.id,
    input.state,
    input.providerCall ?? null,
    Date.now(),
  );
}

export async function listVoiceCallIds(t: Tenant, input: { state?: "live" | "ended" | null; limit: number }): Promise<string[]> {
  t.ensureVoiceTables();
  const limit = Math.max(1, Math.min(100, Math.trunc(input.limit || 50)));
  const rows = input.state === "ended"
    ? t.ctx.storage.sql
        .exec<{ id: string }>(
          `SELECT id FROM voice_calls WHERE state = 'ended' ORDER BY created_at DESC, id DESC LIMIT ?1`,
          limit,
        )
        .toArray()
    : input.state === "live"
      ? t.ctx.storage.sql
          .exec<{ id: string }>(
            `SELECT id FROM voice_calls WHERE state != 'ended' ORDER BY created_at DESC, id DESC LIMIT ?1`,
            limit,
          )
          .toArray()
      : t.ctx.storage.sql
          .exec<{ id: string }>(
            `SELECT id FROM voice_calls ORDER BY created_at DESC, id DESC LIMIT ?1`,
            limit,
          )
          .toArray();
  return rows.map((r) => r.id);
}

export async function getElevenLabsWebhook(t: Tenant, keyHash: string): Promise<{ webhookId: string; sealedSecret: string } | null> {
  t.ensureVoiceTables();
  const row = t.ctx.storage.sql
    .exec<{ webhook_id: string; sealed_secret: string }>(
      `SELECT webhook_id, sealed_secret FROM elevenlabs_call_webhooks WHERE key_hash = ?1 LIMIT 1`,
      keyHash,
    )
    .toArray()[0];
  return row ? { webhookId: row.webhook_id, sealedSecret: row.sealed_secret } : null;
}

export async function putElevenLabsWebhook(t: Tenant, input: {
    keyHash: string;
    webhookId: string;
    sealedSecret: string;
  }): Promise<{ webhookId: string; sealedSecret: string }> {
  t.ensureVoiceTables();
  return t.ctx.storage.transactionSync(() => {
    const existing = t.ctx.storage.sql
      .exec<{ webhook_id: string; sealed_secret: string }>(
        `SELECT webhook_id, sealed_secret FROM elevenlabs_call_webhooks WHERE key_hash = ?1 LIMIT 1`,
        input.keyHash,
      )
      .toArray()[0];
    if (existing) return { webhookId: existing.webhook_id, sealedSecret: existing.sealed_secret };
    t.ctx.storage.sql.exec(
      `INSERT INTO elevenlabs_call_webhooks (key_hash, webhook_id, sealed_secret, created_at)
         VALUES (?1, ?2, ?3, ?4)`,
      input.keyHash,
      input.webhookId,
      input.sealedSecret,
      Date.now(),
    );
    return { webhookId: input.webhookId, sealedSecret: input.sealedSecret };
  });
}

export async function findElevenLabsAgent(t: Tenant, input: {
    keyHash: string;
    model: string;
    personaHash: string;
  }): Promise<{ agentId: string; sealedToolSecret: string } | null> {
  t.ensureVoiceTables();
  const row = t.ctx.storage.sql
    .exec<{ agent_id: string; sealed_tool_secret: string }>(
      `SELECT agent_id, sealed_tool_secret FROM elevenlabs_call_agents
         WHERE key_hash = ?1 AND model = ?2 AND persona_hash = ?3 LIMIT 1`,
      input.keyHash,
      input.model,
      input.personaHash,
    )
    .toArray()[0];
  if (!row) return null;
  t.ctx.storage.sql.exec(
    `UPDATE elevenlabs_call_agents SET last_used_at = ?2 WHERE agent_id = ?1`,
    row.agent_id,
    Date.now(),
  );
  return { agentId: row.agent_id, sealedToolSecret: row.sealed_tool_secret };
}

export async function putElevenLabsAgent(t: Tenant, input: {
    keyHash: string;
    model: string;
    personaHash: string;
    agentId: string;
    sealedToolSecret: string;
  }): Promise<{ agentId: string; sealedToolSecret: string }> {
  t.ensureVoiceTables();
  return t.ctx.storage.transactionSync(() => {
    const existing = t.ctx.storage.sql
      .exec<{ agent_id: string; sealed_tool_secret: string }>(
        `SELECT agent_id, sealed_tool_secret FROM elevenlabs_call_agents
           WHERE key_hash = ?1 AND model = ?2 AND persona_hash = ?3 LIMIT 1`,
        input.keyHash,
        input.model,
        input.personaHash,
      )
      .toArray()[0];
    if (existing) return { agentId: existing.agent_id, sealedToolSecret: existing.sealed_tool_secret };
    const now = Date.now();
    t.ctx.storage.sql.exec(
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

export async function getElevenLabsAgentById(t: Tenant, agentId: string): Promise<{ keyHash: string; sealedToolSecret: string } | null> {
  t.ensureVoiceTables();
  const row = t.ctx.storage.sql
    .exec<{ key_hash: string; sealed_tool_secret: string }>(
      `SELECT key_hash, sealed_tool_secret FROM elevenlabs_call_agents WHERE agent_id = ?1 LIMIT 1`,
      agentId,
    )
    .toArray()[0];
  return row ? { keyHash: row.key_hash, sealedToolSecret: row.sealed_tool_secret } : null;
}

export async function deleteElevenLabsAgent(t: Tenant, agentId: string): Promise<boolean> {
  t.ensureVoiceTables();
  const existing = t.ctx.storage.sql
    .exec<{ agent_id: string }>(`SELECT agent_id FROM elevenlabs_call_agents WHERE agent_id = ?1 LIMIT 1`, agentId)
    .toArray();
  if (existing.length === 0) return false;
  t.ctx.storage.sql.exec(`DELETE FROM elevenlabs_call_agents WHERE agent_id = ?1`, agentId);
  return true;
}

export async function listElevenLabsCache(t: Tenant): Promise<{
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
  t.ensureVoiceTables();
  const agents = t.ctx.storage.sql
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
  const webhooks = t.ctx.storage.sql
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

export async function clearElevenLabsCache(t: Tenant, filter?: {
    agentId?: string;
    model?: string;
    includeWebhooks?: boolean;
  }): Promise<{ deletedAgents: number; deletedWebhooks: number }> {
  t.ensureVoiceTables();
  return t.ctx.storage.transactionSync(() => {
    let deletedAgents = 0;
    if (filter?.agentId) {
      const count = t.ctx.storage.sql
        .exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM elevenlabs_call_agents WHERE agent_id = ?1`, filter.agentId)
        .one().cnt;
      t.ctx.storage.sql.exec(`DELETE FROM elevenlabs_call_agents WHERE agent_id = ?1`, filter.agentId);
      deletedAgents = Number(count ?? 0);
    } else if (filter?.model) {
      const count = t.ctx.storage.sql
        .exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM elevenlabs_call_agents WHERE model = ?1`, filter.model)
        .one().cnt;
      t.ctx.storage.sql.exec(`DELETE FROM elevenlabs_call_agents WHERE model = ?1`, filter.model);
      deletedAgents = Number(count ?? 0);
    } else {
      const count = t.ctx.storage.sql
        .exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM elevenlabs_call_agents`)
        .one().cnt;
      t.ctx.storage.sql.exec(`DELETE FROM elevenlabs_call_agents`);
      deletedAgents = Number(count ?? 0);
    }
    let deletedWebhooks = 0;
    if (filter?.includeWebhooks) {
      const count = t.ctx.storage.sql
        .exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM elevenlabs_call_webhooks`)
        .one().cnt;
      t.ctx.storage.sql.exec(`DELETE FROM elevenlabs_call_webhooks`);
      deletedWebhooks = Number(count ?? 0);
    }
    return { deletedAgents, deletedWebhooks };
  });
}

export async function upsertElevenLabsConversation(t: Tenant, input: {
    providerCall: string;
    callId: string;
    tenantId: string;
    state: string;
  }): Promise<void> {
  t.ensureVoiceTables();
  t.ctx.storage.sql.exec(
    `INSERT INTO elevenlabs_conversations (provider_call, call_id, tenant_id, state, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT(provider_call) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at`,
    input.providerCall,
    input.callId,
    input.tenantId,
    input.state,
    Date.now(),
  );
}

export async function findElevenLabsConversation(t: Tenant, providerCall: string, liveOnly = false): Promise<{ callId: string; tenantId: string; state: string } | null> {
  t.ensureVoiceTables();
  const row = liveOnly
    ? t.ctx.storage.sql
        .exec<{ call_id: string; tenant_id: string; state: string }>(
          `SELECT call_id, tenant_id, state FROM elevenlabs_conversations WHERE provider_call = ?1 AND state = 'live' LIMIT 1`,
          providerCall,
        )
        .toArray()[0]
    : t.ctx.storage.sql
        .exec<{ call_id: string; tenant_id: string; state: string }>(
          `SELECT call_id, tenant_id, state FROM elevenlabs_conversations WHERE provider_call = ?1 LIMIT 1`,
          providerCall,
        )
        .toArray()[0];
  return row ? { callId: row.call_id, tenantId: row.tenant_id, state: row.state } : null;
}
