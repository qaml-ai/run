// The sweep opens only these runtime-owned fields.
import { configJsonSealState, isSealedHeaderValue } from "./tool-header-seal.ts";

export type VaultNamespace = "TenantDO" | "AgentDO" | "ChannelDO" | "AgentCoreDO";
export const vaultSites: Record<VaultNamespace, Record<string, readonly string[]>> = {
  TenantDO: {
    agents_index: ["sealed_token"],
    provider_keys: ["sealed_api_key", "sealed_headers_json"],
    scoped_provider_keys: ["sealed_api_key", "sealed_headers_json"],
    webhooks: ["sealed_secret"],
    otel_config: ["sealed_headers"],
    task_notify_secrets: ["sealed_secret"],
    cma_webhook_endpoints: ["sealed_secret"],
    channels: ["sealed_secret", "sealed_credentials", "sealed_webhook_secret", "agent_config_json"],
    definitions: ["config_json"],
    apply_undo: ["config_json"],
    team_members: ["key_sealed"],
    team_invites: ["token_sealed"],
    console_accounts: ["sealed_console_key"],
    elevenlabs_call_webhooks: ["sealed_secret"],
    elevenlabs_call_agents: ["sealed_tool_secret"],
    tenant_webhook_deliveries: ["message_json"],
    compat_docs: ["doc_json"],
  },
  AgentDO: {
    config: ["config_json"],
    apply_undo: ["config_json"],
    browser_sessions: ["sealed_state"],
    browser_profiles: ["sealed"],
    browser_run_credentials: ["sealed"],
    pi_tasks: ["record"],
    app_webhook_deliveries: ["message_json"],
    pending_channel_replies: ["message_json"],
  },
  ChannelDO: { kv: ["v"] },
  AgentCoreDO: { ac_access_keys: ["sealed"] },
};

type Json = Record<string, unknown>;
function object(value: unknown): Json {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : {};
}

export type VaultField = { path: string[]; old: string; aad?: string; header?: string; tenant?: string; replace(value: string): void };
export class MalformedVaultRow extends Error {}
export type SiteRow = Record<string, SqlStorageValue>;

// Extract setters from a freshly parsed copy. The caller repeats this on the current row inside its CAS transaction.
export function fieldsOf(table: string, col: string, row: SiteRow, tenant: string) {
  let value = String(row[col]);
  const fields: VaultField[] = [];
  let encode = () => value;
  let waitingUntil: number | null = null;
  function field(doc: Json, key: string, path: string[], aad?: string) {
    if (typeof doc[key] === "string" && doc[key]) fields.push({
      path: [...path, key], old: doc[key] as string, aad, replace: updated => { doc[key] = updated; },
    });
  }
  function headers(cfg: Json, id: string) {
    for (const group of ["mcpServers", "tools"]) {
      const items = cfg[group];
      if (!Array.isArray(items)) continue;
      for (const [idx, item] of items.entries()) {
        const bag = object(object(item).headers);
        for (const [header, old] of Object.entries(bag)) {
          if (isSealedHeaderValue(old)) fields.push({ path: [group, String(idx), "headers", header], old, header, tenant: id,
            replace: updated => { bag[header] = updated; } });
        }
      }
    }
  }

  if (["config_json", "agent_config_json", "doc_json", "record", "message_json", "v"].includes(col)) {
    if (table === "kv" && row.k !== "config") return { fields, encode, waitingUntil };
    const doc = object(JSON.parse(value));
    encode = () => JSON.stringify(doc);
    if (col === "config_json" || col === "agent_config_json") {
      headers(doc, table === "config" || (table === "apply_undo" && !tenant) ? String(doc.tenantId) : tenant);
    } else if (table === "kv") {
      for (const name of ["sealedSecret", "sealedCredentials", "sealedWebhookSecret"]) field(doc, name, []);
      if (typeof doc.agentConfigJson === "string") {
        const cfg = object(JSON.parse(doc.agentConfigJson));
        headers(cfg, String(doc.tenantId));
        encode = () => JSON.stringify({ ...doc, agentConfigJson: JSON.stringify(cfg) });
      }
    } else if (col === "message_json" && doc.kind === "channel_reply") {
      field(doc, "sealedSecret", []);
    } else if (table === "pi_tasks") {
      const state = object(doc.state);
      // Pi sleeps for signals or a deadline, and waits for joined tasks. Abort marks cancel either park.
      if ((state.status === "sleeping" || state.status === "waiting") && !doc.abortRequested
          && !(typeof state.until === "number" && state.until <= Date.now())) {
        const parked = object(object(state.checkpoint).checkpoint);
        field(parked, "sealedState", ["state", "checkpoint", "checkpoint"]);
        waitingUntil = typeof state.until === "number" ? state.until : null;
      }
    } else if (table === "compat_docs") {
      const ns = String(row.namespace);
      if (ns === "oai.agent" || ns === "oai.session") field(doc, "sealed", []);
      if (ns === "oai.automation" || ns === "cma.deployment") {
        const camel = object(doc.camel);
        field(camel, "keySealed", ["camel"]);
        field(camel, ns === "oai.automation" ? "requestSealed" : "resourcesSealed", ["camel"]);
      }
      if (ns === "cma.github_token") field(object(doc.token), "sealed", ["token"], `github-token:${tenant}:${row.id}`);
      // Native credentials (credentials/native.ts): the value only, bound to the record's internal id.
      if (ns === "v2.credential") field(object(doc.credential), "sealed", ["credential"], `vault-credential:${tenant}:v2:${row.id}`);
      if (ns === "oai.vault_credential" || ns === "cma.vault_credential") {
        const credential = object(doc.credential);
        const aad = `vault-credential:${tenant}:${ns.split(".")[0]}:${row.id}`;
        field(credential, "sealed", ["credential"], aad);
        field(object(credential.oauth), "sealed_refresh", ["credential", "oauth"], aad + ":refresh");
        field(object(credential.oauth), "sealed_client_secret", ["credential", "oauth"], aad + ":client_secret");
      }
    }
  } else {
    let aad: string | undefined;
    if (table === "otel_config") aad = `otel:${tenant}:${row.scope}`;
    if (table === "team_invites") aad = String(row.id);
    if (table === "ac_access_keys") {
      const id = String(row.access_key_id);
      const match = /^CRAK_([A-Za-z0-9_-]{1,64})_[0-9a-f]{40}$/.exec(id);
      if (!match) throw new MalformedVaultRow("Malformed access-key id");
      aad = `camelrun/agentcore-access-key\u0000v1\u0000${match[1]}\u0000${id}`;
    }
    if (value) fields.push({ path: [], aad, old: value, replace: updated => { value = updated; } });
  }
  return { fields, encode, waitingUntil };
}

export function headerStateUpdate(col: string, encoded: string, hasState: boolean) {
  return hasState && (col === "config_json" || col === "agent_config_json") ? configJsonSealState(encoded) : null;
}
