import { getAgentStub } from "../agent/shared.ts";
import { resolveAgentPolicy } from "../lib/agent-policy.ts";
import { openConfigHeaders } from "../lib/tool-header-seal.ts";
import { mintAgentToken, randomId, sealSecret, sha256Hex, vaultKeys } from "../crypto.ts";
import { languageInput } from "../lib/language.ts";
import { retirementOf, storedModelId } from "../model-ids.ts";
import { requestsDefaultModel } from "../starter-credit.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { normalizeWebProviders, extractApiError, type AgentUpsertInput, type Env } from "../types.ts";
import { assertCredentialsConfirmed, credentialsUnconfirmed, definitionAgentBindings } from "../credentials/native.ts";
import { isPreNativeBindingRejection } from "../lib/egress-secrets.ts";

/** What agent provisioning needs to know about a channel. */
export interface ChannelAgentSource {
  id: string;
  tenantId: string;
  name: string;
  kind: string;
  definition: string | null;
  agentConfigJson: string;
  /** Set for adapter channels: the agent learns its channel (for send_channel_message). Legacy http leaves it out. */
  bindChannel: boolean;
}

/** Legacy agent key (http kind and v1 webhook channels): `ch_<channel>_<thread>`, unchanged. */
export function legacyAgentKey(channelId: string, threadId: string): string {
  const safeThread = threadId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "default";
  const safeChan = channelId.replace(/[^a-zA-Z0-9_-]/g, "_");
  return `ch_${safeChan}_${safeThread}`;
}

/**
 * Agent key for one end user of a `scope: "user"` http channel: `ch_<channel>_uh_<sha256(endUser) hex>`, so two end
 * users never share an agent. (Before this, the key was `legacyAgentKey(channel, "u_" + endUser)`.)
 */
export async function endUserAgentKey(channelId: string, endUser: string): Promise<string> {
  const safeChan = channelId.replace(/[^a-zA-Z0-9_-]/g, "_");
  return `ch_${safeChan}_uh_${await sha256Hex(endUser)}`;
}

/**
 * Agent key for a conversation of an adapter channel: deterministic, so the SDK can address the same agent.
 * `ch_<channel>_<readable part>_<first 10 hex of sha256(conversationKey)>`; the hash keeps distinct keys distinct
 * after the readable part is sanitised and cut.
 */
export async function adapterAgentKey(channelId: string, conversationKey: string): Promise<string> {
  const safeChan = channelId.replace(/[^a-zA-Z0-9_-]/g, "_");
  const readable = conversationKey.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 40);
  const digest = (await sha256Hex(conversationKey)).slice(0, 10);
  return `ch_${safeChan}_${readable}_${digest}`;
}

/**
 * Create the conversation's agent on first use, and re-apply the channel's definition and config on every delivery so
 * definition edits reach existing channel agents (behaviour carried over from the inline path).
 */
export async function ensureChannelAgent(
  env: Env,
  channel: ChannelAgentSource,
  agentKey: string,
): Promise<{ agentId: string; created: boolean }> {
  const tenantStub = getTenantStub(env, channel.tenantId);
  const defEntry = channel.definition ? await tenantStub.getDefinition(channel.definition, true) : null;
  const defCfg = defEntry?.config ?? null;
  let channelCfg: AgentUpsertInput = {};
  try {
    channelCfg = JSON.parse(channel.agentConfigJson) as AgentUpsertInput;
  } catch {
    channelCfg = {};
  }
  // The channel's header values are stored sealed (V2-L16); the agent gets them opened and seals its own copy.
  channelCfg = await openConfigHeaders(env, channel.tenantId, channelCfg);
  const config: AgentUpsertInput = { ...defCfg, ...channelCfg };
  // Deliveries re-apply saved settings as a new agent upsert. Leave the source rows and live aliases intact.
  const retired = retirementOf(config.model);
  if (retired) config.model = retired.replacement;
  // Every delivery applies the definition and channel's policy in full: a field neither sets is cleared, as the
  // fields below are.
  const resolved = resolveAgentPolicy(env, defCfg, channelCfg);
  const policy = {
    builtinTools: resolved.builtinTools ?? null,
    approvalRequired: resolved.approvalRequired ?? [],
    network: resolved.network ?? null,
    webTools: resolved.webTools ?? null,
    webProviders: normalizeWebProviders(config.webProviders ?? null),
    workspace: resolved.workspace ?? null,
    sandbox: resolved.sandbox ?? null,
    instanceType: resolved.instanceType ?? null,
    vmIdleTimeoutS: resolved.vmIdleTimeoutS ?? null,
    vmPrewarm: resolved.vmPrewarm ?? null,
  };
  const followsDefault = requestsDefaultModel(config.model);
  const mergedInstructions = config.instructions ?? `Channel agent for ${channel.name}.`;
  const existing = await tenantStub.resolveAgent(agentKey);
  const adoptDefault = followsDefault && existing?.model !== "camelrun/default";
  let model = config.model;
  if (followsDefault) {
    model = adoptDefault ? storedModelId((await tenantStub.getMe()).defaultModel, env) : undefined;
  }
  // Files tools provision a workspace lazily. Keep it on later deliveries unless the channel or definition
  // explicitly selects (or clears) a repo.
  const repoId = config.repoId !== undefined ? config.repoId : existing?.repoId ?? null;
  const repo = repoId ? await tenantStub.getRepo(repoId) : null;
  const branch = config.branch ?? existing?.branch ?? "refs/heads/main";
  const agentId = existing?.id ?? randomId("agt", 8);
  const agentStub = getAgentStub(env, agentId);

  if (!existing) {
    const { token, tokenHash } = await mintAgentToken(channel.tenantId, agentId);
    const sealedToken = await sealSecret(token, vaultKeys(env));
    await tenantStub.upsertAgentIndex({
      system: false, binding: defEntry?.binding,
      id: agentId, key: agentKey, tokenHash, sealedToken, repoId, branch, definitionSlug: channel.definition,
      model: followsDefault ? "camelrun/default" : config.model!, keyScope: config.keyScope,
    });
  } else {
    await tenantStub.updateAgentRepo(agentId, repoId, branch);
  }

  // The definition's native credentials, resolved as `PUT /v2/agents/:key` does (credentials/native.ts): re-applied
  // on every delivery like the rest of the definition, so a credential the definition drops leaves its agents too, and
  // so does every credential of a definition that was deleted or that the channel no longer names: the agent index
  // keeps the agent's last definition slug, so an agent that had one has its state read and its stale bindings
  // cleared. An agent that never had a definition, of a channel without one, has nothing to resolve and skips the
  // state read, leaving its bindings as they are, as hosted MCP's `upsert_agent` does.
  let bindings: Awaited<ReturnType<typeof definitionAgentBindings>>;
  if (channel.definition || existing?.definition) {
    const state = existing ? await agentStub.getState().catch((err: unknown) => {
      if (extractApiError(err)?.code === "agent_not_initialized") return null;
      throw err;
    }) : null;
    bindings = await definitionAgentBindings({ env, tenantId: channel.tenantId, tenant: tenantStub }, defCfg?.credentials, state, { network: policy.network, sandbox: policy.sandbox });
  }
  let result: Awaited<ReturnType<typeof agentStub.initAgent>>;
  try {
    result = await agentStub.initAgent({
    id: agentId,
    tenantId: channel.tenantId,
    key: agentKey,
    model,
    followsDefault: adoptDefault,
    defaultModel: adoptDefault ? model : undefined,
    thinkingLevel: config.thinkingLevel ?? null,
    keyScope: config.keyScope ?? null,
    instructions: mergedInstructions,
    language: config.language !== undefined ? languageInput(config.language) : null,
    definition: channel.definition,
    tools: config.tools ?? [],
    mcpServers: config.mcpServers ?? [],
    toolIdentity: config.toolIdentity ?? null,
    builtins: config.builtins ?? [],
    ...policy,
    skills: config.skills ?? [],
    repoId,
    lineage: repo?.lineage ?? null,
    branch,
    queue: { mode: config.queue?.mode ?? "each", windowMs: config.queue?.windowMs ?? 0 },
    spendLimitUsd: config.spendLimitUsd ?? 10,
    idleTtlSeconds: config.idleTtlSeconds ?? 86400,
    compactThresholdTokens: config.compactThresholdTokens ?? 0,
    compactOnIdle: config.compactOnIdle ?? null,
    dreaming: { enabled: config.dreaming?.enabled ?? false, idleSeconds: config.dreaming?.idleSeconds ?? 3600 },
    ...(config.history !== undefined ? { history: config.history } : {}),
    ...(channel.bindChannel ? { channel: { id: channel.id, kind: channel.kind } } : {}),
    ...(bindings !== undefined ? { egressSecrets: bindings.length ? bindings : null } : {}),
    });
  } catch (err) {
    if (bindings !== undefined && isPreNativeBindingRejection(err)) throw credentialsUnconfirmed();
    throw err;
  }
  if (bindings !== undefined) assertCredentialsConfirmed(result.config, bindings, undefined);
  // Nothing runs before this returns: the delivery starts its run only after.
  return { agentId, created: !existing };
}
