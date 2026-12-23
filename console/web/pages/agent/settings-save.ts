import { parseLimits, sameLimits, type LimitDraft } from "@/lib/run-limits";
import { parseSize, type SizeDraft, type SizeEdit } from "@/lib/sandbox-size";
import { vmSizeKey } from "../../../../v2/shared/vm-size";
import { api as defaultApi, ApiError, type AgentDetail, type BuiltinSuite } from "@/lib/api";

/**
 * Saving an agent's settings without losing anything the form doesn't show.
 *
 * How the API updates an agent (v2/worker/src/index.ts, agent-do.ts `initAgent`, tenant-do.ts
 * `authorizeAndPrepareAgent`):
 * - `PUT /v2/agents/:key` merges: every field the body leaves out keeps its stored value (`incoming.x ?? existing.x`),
 *   and a definition is only applied when the body names one. So a PUT that carries just the changed
 *   `instructions` / `builtins` is safe. It must go to the agent's key, never its id: the path segment is written back
 *   as the agent's key. It has no "is it busy?" check, and a PUT for an unknown key creates a new agent, so the agent
 *   is read first to make sure it still exists.
 * - MCP servers are sent only for a bearer credential change. The API keeps masked headers by server, origin and
 *   header name. A PUT never carries `tools` or `model`: a PUT skips the engine's model switch, so the model goes through
 *   `PATCH /v2/agents/:id/model`, which also refuses while a run is active and checks `expectedModel`.
 * - The spend limit goes through `PATCH /v2/agents/:id/spend-limit` (idle only, checks the expected value).
 *
 * Order: the two PATCHes first (they're the ones a busy agent refuses), then the PUT. The first failure stops the
 * save; whatever saved before it stays saved and is reported.
 */

export type SettingsField = "model" | "spendLimitUsd" | "instructions" | "builtins" | "webProviders" | "runLimits" | "credentials" | "mcpServers" | "sandbox";

type Connections = Partial<Pick<AgentDetail, "credentials" | "mcpServers">>;

/** A bearer credential replaces any inline Authorization header. Keep the other headers, including hidden values. */
export function withBearer(server: AgentDetail["mcpServers"][number], credential: string): AgentDetail["mcpServers"][number] {
  const { auth, headers, ...rest } = server;
  if (!credential) return auth ? { ...rest, ...(headers && { headers }) } : server;
  const others = Object.entries(headers ?? {}).filter(([name]) => name.toLowerCase() !== "authorization");
  return { ...rest, ...(others.length && { headers: Object.fromEntries(others) }), auth: { type: "credential", credential } };
}

/** The fields a person changed, already parsed. Leave a field out when it's unchanged. */
export interface AgentEdits extends Connections {
  sandbox?: SizeEdit;
  model?: string;
  spendLimitUsd?: number;
  runLimits?: AgentDetail["runLimits"];
  instructions?: string;
  builtins?: BuiltinSuite[];
  webProviders?: AgentDetail["webProviders"];
}

/** What the form holds that differs from the agent, as typed. The session page keeps it, so it survives a tab switch. */
export interface SettingsDraft extends Connections {
  sandbox?: SizeDraft;
  instructions?: string;
  model?: string;
  builtins?: BuiltinSuite[];
  webProviders?: AgentDetail["webProviders"];
  spendLimit?: string;
  runLimits?: LimitDraft;
}

const DRAFT_KEY: Record<SettingsField, keyof SettingsDraft> = {
  sandbox: "sandbox",
  credentials: "credentials",
  mcpServers: "mcpServers",
  instructions: "instructions",
  model: "model",
  builtins: "builtins",
  webProviders: "webProviders",
  spendLimitUsd: "spendLimit",
  runLimits: "runLimits",
};

/**
 * The draft after a save of `submitted`: a saved field goes only while it still holds what was sent. One typed while
 * the save (or the reload after it) was on its way stays, unsaved (#1453).
 */
export function draftAfterSave(current: SettingsDraft, submitted: SettingsDraft, saved: readonly SettingsField[]): SettingsDraft {
  const left = { ...current };
  for (const field of saved) {
    const key = DRAFT_KEY[field];
    if (JSON.stringify(current[key]) === JSON.stringify(submitted[key])) delete left[key];
  }
  return left;
}

/** "$8.50" typed as "8.5", "8.50" or "$8.50"; undefined unless it's a finite amount of $0 or more. */
function parseAmount(text: string): number | undefined {
  const clean = text.trim().replace(/^\$/, "");
  if (!/^\d+(\.\d+)?$/.test(clean)) return undefined;
  const value = Number(clean);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** The edits a draft asks for, parsed; and whether every edited field is valid. */
export function draftEdits(agent: AgentForSave, draft: SettingsDraft) {
  const spend = draft.spendLimit === undefined ? undefined : parseAmount(draft.spendLimit);
  const limits = parseLimits(agent.runLimits, draft.runLimits ?? {});
  const size = parseSize(agent.sandbox, draft.sandbox);
  const edits: AgentEdits = {
    sandbox: size.edit,
    credentials: draft.credentials,
    mcpServers: draft.mcpServers,
    runLimits: limits.changed,
    instructions: draft.instructions,
    model: draft.model,
    builtins: draft.builtins,
    webProviders: draft.webProviders,
    spendLimitUsd: spend,
  };
  const problems = {
    sandbox: size.invalid,
    runLimits: limits.errors,
    model: draft.model !== undefined && !draft.model.trim() ? "Pick a model." : undefined,
    spendLimit: draft.spendLimit !== undefined && spend === undefined ? "Use an amount of $0 or more, like 10 or 2.50." : undefined,
  };
  return { changed: changedEdits(agent, edits), problems };
}

/** True when the draft has anything to save or to fix. */
export function draftIsDirty(agent: AgentForSave, draft: SettingsDraft) {
  const { changed, problems } = draftEdits(agent, draft);
  return Object.keys(changed).length > 0 || !!problems.model || !!problems.spendLimit || !!problems.runLimits || problems.sandbox;
}

export interface SaveStep {
  fields: SettingsField[];
  method: "PATCH" | "PUT";
  path: string;
  body: Record<string, unknown>;
}

export interface SaveResult {
  saved: SettingsField[];
  failed?: { fields: SettingsField[]; error: Error };
}

type AgentForSave = Connections & Pick<AgentDetail, "id" | "key" | "model" | "spendLimitUsd" | "instructions" | "builtins" | "webProviders" | "runLimits" | "sandbox">;

/** Same tools, whatever the order or repeats. */
const sameTools = (a: readonly string[], b: readonly string[]) => {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every(tool => right.has(tool));
};

/** Only the edits that differ from what the agent has now. */
export function changedEdits(agent: AgentForSave, edits: AgentEdits): AgentEdits {
  const out: AgentEdits = {};
  if (edits.sandbox && vmSizeKey(edits.sandbox.instanceType) !== vmSizeKey(agent.sandbox?.instanceType)) out.sandbox = edits.sandbox;
  if (edits.credentials !== undefined && JSON.stringify(edits.credentials) !== JSON.stringify(agent.credentials ?? [])) out.credentials = edits.credentials;
  if (edits.mcpServers && JSON.stringify(edits.mcpServers) !== JSON.stringify(agent.mcpServers)) out.mcpServers = edits.mcpServers;
  const model = edits.model?.trim();
  if (model && model !== agent.model) out.model = model;
  if (edits.spendLimitUsd !== undefined && edits.spendLimitUsd !== agent.spendLimitUsd) out.spendLimitUsd = edits.spendLimitUsd;
  if (edits.runLimits !== undefined && !sameLimits(agent.runLimits, edits.runLimits)) out.runLimits = edits.runLimits;
  if (edits.instructions !== undefined && edits.instructions !== agent.instructions) out.instructions = edits.instructions;
  if (edits.webProviders !== undefined && JSON.stringify(edits.webProviders) !== JSON.stringify(agent.webProviders ?? null)) out.webProviders = edits.webProviders;
  if (edits.builtins !== undefined && !sameTools(edits.builtins, agent.builtins)) out.builtins = edits.builtins;
  return out;
}

/** The requests a save makes, in order. */
export function planAgentSave(agent: AgentForSave, edits: AgentEdits): SaveStep[] {
  const changed = changedEdits(agent, edits);
  const byId = `/v2/agents/${encodeURIComponent(agent.id)}`;
  const steps: SaveStep[] = [];
  if (changed.model !== undefined) {
    steps.push({ fields: ["model"], method: "PATCH", path: `${byId}/model`, body: { model: changed.model, expectedModel: agent.model } });
  }
  if (changed.spendLimitUsd !== undefined) {
    steps.push({
      fields: ["spendLimitUsd"],
      method: "PATCH",
      path: `${byId}/spend-limit`,
      body: { spendLimitUsd: changed.spendLimitUsd, expectedSpendLimitUsd: agent.spendLimitUsd },
    });
  }
  const put: Record<string, unknown> = {};
  const putFields: SettingsField[] = [];
  if (changed.sandbox) {
    put.sandbox = { ...agent.sandbox, ...changed.sandbox };
    putFields.push("sandbox");
  }
  for (const name of ["credentials", "mcpServers"] as const) {
    if (changed[name] !== undefined) {
      put[name] = changed[name];
      putFields.push(name);
    }
  }
  if (changed.runLimits !== undefined) {
    put.runLimits = changed.runLimits;
    putFields.push("runLimits");
  }
  if (changed.instructions !== undefined) {
    put.instructions = changed.instructions;
    putFields.push("instructions");
  }
  if (changed.webProviders !== undefined) {
    put.webProviders = changed.webProviders;
    putFields.push("webProviders");
  }
  if (changed.builtins !== undefined) {
    put.builtins = changed.builtins;
    putFields.push("builtins");
  }
  if (putFields.length) steps.push({ fields: putFields, method: "PUT", path: `/v2/agents/${encodeURIComponent(agent.key)}`, body: put });
  return steps;
}

/** Run the plan. `call` is the API client (tests pass their own). */
export async function saveAgentSettings(agent: AgentForSave, edits: AgentEdits, call: typeof defaultApi = defaultApi, sessionConfig = false): Promise<SaveResult> {
  const steps = planAgentSave(agent, edits);
  const saved: SettingsField[] = [];
  for (const step of steps) {
    try {
      if (step.method === "PUT") {
        // A PUT to a name nobody has creates an agent; make sure this one is still there under the same name.
        const current = await call<AgentDetail>(`/v2/agents/${encodeURIComponent(agent.id)}`);
        if (current.key !== agent.key) throw new ApiError(409, "This agent's name changed. Reload the page and try again.", "key_changed");
        if (step.fields.includes("sandbox") && JSON.stringify(current.sandbox) !== JSON.stringify(agent.sandbox)) {
          throw new ApiError(409, "The sandbox settings changed. Reload the page and try again.");
        }
        for (const name of ["credentials", "mcpServers"] as const) {
          if (step.fields.includes(name) && JSON.stringify(current[name]) !== JSON.stringify(agent[name])) {
            throw new ApiError(409, "This agent’s connections changed. Reload the page and try again.");
          }
        }
      }
      // A bearer edit resends every server. Only v2 PUT accepts existing vault bindings.
      const hasVaultServer = step.fields.includes("mcpServers") &&
        edits.mcpServers?.some(server => "vaultOAuth" in server || "vaultWag" in server);
      if (sessionConfig && !hasVaultServer && step.method === "PUT" && step.fields.every(field =>
        field === "instructions" || field === "builtins" || field === "mcpServers")) {
        await call(`/v3/sessions/${encodeURIComponent(agent.id)}/config`, { method: "PATCH", body: step.body });
      } else {
        await call(step.path, { method: step.method, body: step.body });
      }
      saved.push(...step.fields);
    } catch (caught) {
      return { saved, failed: { fields: step.fields, error: caught instanceof Error ? caught : new Error(String(caught)) } };
    }
  }
  return { saved };
}
