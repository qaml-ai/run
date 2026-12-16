/**
 * An agent's policy fields: `builtinTools`, `approvalRequired`, `network`, `webTools`, `workspace` and `sandbox` (its environment,
 * `sandbox.instanceType`, the VM's size, held apart as `instanceType`, and `sandbox.idleTimeoutSeconds`, the VM's idle
 * window, held apart as `vmIdleTimeoutS`).
 *
 * An agent can be made from several layers of config: a definition, then a channel's config or an import's, then the
 * request. Every way of making an agent resolves these fields here, once, before its object is initialized, and uses
 * the result for the policy check, the stored config and provisioning alike. A layer that sets a field wins, an
 * explicit empty list and `null` included; a field no layer sets is absent (the agent keeps what it has).
 */
import { ApiError, normalizeWebProviders, type AgentConfig, type BuiltinSuite, type AgentHistoryStoreBinding, type AgentMemoryStoreBinding, type AgentUpsertInput, type DelegateConfig, type Env } from "../types.ts";
import { normalizeNetworkPolicy, type NetworkPolicy } from "./network-policy.ts";
import { normalizeSandboxEnvironment, sandboxBuildSpec, type SandboxEnvironment } from "./sandbox-env.ts";
import { normalizeVmIdleTimeout } from "./vm-idle.ts";
import { normalizeVmPrewarm, type VmPrewarmMode } from "./vm-prewarm.ts";
import { effectiveVmSize, isVmSize, normalizeInstanceType, VM_SIZES, type VmSize } from "./vm-size.ts";
import { combineWebTools, normalizeWebTools, type WebToolsPolicy } from "./web-tool-policy.ts";
import { normalizeWorkspaceAccess, type WorkspaceAccess } from "./workspace-access.ts";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export const BUILTIN_SUITES = [
  "files", "images", "browser", "bash", "codemode", "delegate", "swarm", "workflows",
  "web_search", "web_fetch", "web_extract", "web_screenshot", "human", "skills", "tool_search", "history", "telemetry",
] as const satisfies readonly BuiltinSuite[];

type ChildPolicy = Pick<AgentUpsertInput, "builtinTools" | "webProviders" | "webTools" | "keyScope">;

/** Child settings may narrow a grant. Null inherits the restriction instead of clearing it. */
export function childPolicy(parent?: ChildPolicy | null, definition?: ChildPolicy | null, overrides?: ChildPolicy) {
  const layers = [parent, definition, overrides];
  let builtinTools: string[] | undefined;
  let webTools: WebToolsPolicy | undefined;
  let disabled = false;
  let order: NonNullable<AgentConfig["webProviders"]>["order"];
  for (const layer of layers) {
    if (!layer) continue;
    const allowed = layer.builtinTools;
    if (allowed) builtinTools = builtinTools ? builtinTools.filter(name => allowed.includes(name)) : allowed;
    webTools = combineWebTools(webTools, layer.webTools ?? undefined);
    const providers = normalizeWebProviders(layer.webProviders ?? null);
    disabled ||= providers?.enabled === false;
    order = providers?.order ?? order;
  }
  return {
    builtinTools,
    webTools: webTools ?? null,
    webProviders: disabled ? { enabled: false } : order ? { order } : null,
    keyScope: parent?.keyScope ?? definition?.keyScope ?? overrides?.keyScope ?? null,
  };
}

export interface AgentPolicy {
  builtinTools?: string[] | null;
  approvalRequired?: string[];
  network?: NetworkPolicy | null;
  webTools?: WebToolsPolicy | null;
  workspace?: WorkspaceAccess | null;
  sandbox?: SandboxEnvironment | null;
  /** `sandbox.instanceType`: null is the deployment's default (stored as none). Set whenever `sandbox` is. */
  instanceType?: VmSize | null;
  /** `sandbox.idleTimeoutSeconds` (lib/vm-idle.ts): null is the deployment's default (stored as none). Set whenever `sandbox` is. */
  vmIdleTimeoutS?: number | null;
  /** `sandbox.prewarm` (lib/vm-prewarm.ts): null is the default (`"auto"`, stored as none). Set whenever `sandbox` is. */
  vmPrewarm?: VmPrewarmMode | null;
}

/**
 * Splits a request's `sandbox` into its environment (`packages`, `setup`, `env`, `files`, `layout`, `services`), its
 * `instanceType`, its `idleTimeoutSeconds` (unvalidated here: its bounds depend on the size, `normalizeVmIdleTimeout`),
 * and its `prewarm` mode (`normalizeVmPrewarm`). They are one object on the API, but only the environment is built and
 * snapshotted: an environment's snapshot serves every size, idle window, and prewarm mode. `sandbox` replaces them all:
 * one that names no `instanceType`, `idleTimeoutSeconds`, or `prewarm` returns that one to the default; `null` clears
 * every one.
 */
export function splitSandboxInput(
  raw: unknown,
  field = "sandbox",
): { environment: unknown; instanceType: VmSize | null; idleTimeoutSeconds: unknown; prewarm: VmPrewarmMode | null } {
  if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) {
    return { environment: raw ?? null, instanceType: null, idleTimeoutSeconds: null, prewarm: null };
  }
  const { instanceType, idleTimeoutSeconds, prewarm, ...environment } = raw as Record<string, unknown>;
  if (instanceType !== undefined && instanceType !== null && !isVmSize(instanceType)) {
    throw new ApiError(400, "invalid_instance_type", `\`${field}.instanceType\` must be one of ${VM_SIZES.join(", ")}, or null for the default`);
  }
  const normalizedPrewarm = normalizeVmPrewarm(prewarm, `${field}.prewarm`);
  return {
    environment: Object.keys(environment).length ? environment : null,
    instanceType: (instanceType as VmSize | null | undefined) ?? null,
    idleTimeoutSeconds: idleTimeoutSeconds ?? null,
    prewarm: normalizedPrewarm,
  };
}

function sandboxPolicy(env: InstanceTypeEnv, raw: unknown) {
  const split = splitSandboxInput(raw);
  const environment = normalizeSandboxEnvironment(split.environment);
  const instanceType = normalizeInstanceType(split.instanceType, env);
  const idleTimeoutSeconds = normalizeVmIdleTimeout(split.idleTimeoutSeconds, effectiveVmSize(instanceType, env));
  if (sandboxBuildSpec(environment) && (env.CAMELFS_CONTAINER_URL || !env.CAMELFS_CONTAINER_DO)) {
    throw new ApiError(501, "environment_unsupported", "Sandbox environments (packages, setup) need the Cloudflare Containers backend with snapshots");
  }
  return { sandbox: environment, instanceType, vmIdleTimeoutS: idleTimeoutSeconds, vmPrewarm: split.prewarm };
}

/**
 * A request's `sandbox` as an agent stores it (`PUT /v2/agents/:key` and Hosted MCP alike): the environment, the VM's
 * instance type, its idle window, and its prewarm mode, set together (`splitSandboxInput`); `null` when it names none
 * of them. An environment that builds (packages, setup) needs the Cloudflare Containers backend: `501` otherwise.
 */
export function normalizeSandboxInput(env: Env, raw: unknown): NonNullable<AgentUpsertInput["sandbox"]> | null {
  const { sandbox: environment, instanceType, vmIdleTimeoutS: idleTimeoutSeconds, vmPrewarm: prewarm } = sandboxPolicy(env, raw);
  return environment || instanceType || idleTimeoutSeconds || prewarm
    ? ({
        ...environment,
        ...(instanceType ? { instanceType } : {}),
        ...(idleTimeoutSeconds ? { idleTimeoutSeconds } : {}),
        ...(prewarm ? { prewarm } : {}),
      } as NonNullable<AgentUpsertInput["sandbox"]>)
    : null;
}

/** V2-L55. Inherit the normalized environment unchanged unless the definition or call overrides it. */
export function delegateSandbox(
  env: InstanceTypeEnv,
  parent: Pick<AgentConfig, "sandbox" | "instanceType" | "vmIdleTimeoutS" | "vmPrewarm">,
  ...layers: unknown[]
) {
  // Explicit nulls clear an earlier override on a reused child key.
  const { sandbox = null, instanceType = null, vmIdleTimeoutS = null } = parent;
  // Only a child definition or call can opt into speculative boots. In auto, parentAgentId suppresses them.
  const vmPrewarm = parent.vmPrewarm === "never" ? parent.vmPrewarm : null;
  if (layers.every(layer => layer === undefined)) return { sandbox, instanceType, vmIdleTimeoutS, vmPrewarm };
  let raw: Record<string, unknown> = { ...sandbox, instanceType, idleTimeoutSeconds: vmIdleTimeoutS, prewarm: vmPrewarm };
  for (const layer of layers) {
    if (layer === undefined) continue;
    if (layer === null) { raw = {}; continue; }
    if (typeof layer !== "object" || Array.isArray(layer)) throw new ApiError(400, "invalid_request", "sandbox must be an object or null");
    // A Dockerfile and its translation are one build recipe. Never mix two recipes.
    if ("dockerfile" in layer || (raw.dockerfile && ("packages" in layer || "setup" in layer || "files" in layer))) {
      for (const key of ["dockerfile", "dockerfileStrict", "dockerfileUnmapped", "buildContext", "packages", "setup", "env", "files"]) delete raw[key];
    }
    raw = { ...raw, ...layer };
  }
  // Validate the inherited idle window against the final VM size.
  return sandboxPolicy(env, raw);
}

/**
 * `approvalRequired`: up to 256 tool names, `prefix*` entries or `!name` exemptions (one exact tool taken out of a
 * prefix entry), each 1-128 characters of `[A-Za-z0-9_.:*!-]`. Matching: `lib/approval.ts`.
 */
export function normalizeApprovalRequired(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length > 256) {
    throw new ApiError(400, "invalid_request", "`approvalRequired` must be an array of at most 256 tool names");
  }
  const out = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "string" || !/^[A-Za-z0-9_.:-]{1,127}\*?$|^\*$|^![A-Za-z0-9_.:-]{1,127}$/.test(entry)) {
      throw new ApiError(
        400,
        "invalid_request",
        "`approvalRequired` entries are tool names, optionally ending in `*`, or `!name` to exempt one tool from a `*` entry",
      );
    }
    out.add(entry);
  }
  return [...out];
}

/** The agent's builtin allowlist also covers the metered codemode globals. */
export function builtinAllowed(cfg: Pick<AgentConfig, "builtinTools">, name: string): boolean {
  return !cfg.builtinTools || cfg.builtinTools.includes(name);
}

/** `builtinTools`: up to 256 builtin tool names; `null` clears the list. */
export function normalizeBuiltinTools(raw: unknown): string[] | null {
  if (raw === null) return null;
  if (!Array.isArray(raw) || raw.length > 256) {
    throw new ApiError(400, "invalid_request", "`builtinTools` must be an array of at most 256 tool names, or null");
  }
  const out = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(entry)) {
      throw new ApiError(400, "invalid_request", "`builtinTools` entries are builtin tool names");
    }
    out.add(entry);
  }
  return [...out];
}

type InstanceTypeEnv = Pick<Env, "CAMELFS_CONTAINER_INSTANCE" | "CAMELFS_VM_SIZES" | "CAMELFS_CONTAINER_URL" | "CAMELFS_CONTAINER_DO" | "CAMELFS_TEST_HOOKS">;

/**
 * The policy fields of `layers` (earliest first: definition, channel or import, request), each validated. A size other
 * than `env`'s default is `501 instance_type_unsupported` where the deployment cannot apply one.
 */
export function resolveAgentPolicy(env: InstanceTypeEnv, ...layers: Array<Partial<AgentUpsertInput> | null | undefined>): AgentPolicy {
  const out: AgentPolicy = {};
  for (const layer of layers) {
    if (!layer) continue;
    if (layer.builtinTools !== undefined) out.builtinTools = normalizeBuiltinTools(layer.builtinTools);
    if (layer.approvalRequired !== undefined) out.approvalRequired = normalizeApprovalRequired(layer.approvalRequired);
    if (layer.network !== undefined) out.network = normalizeNetworkPolicy(layer.network);
    if (layer.webTools !== undefined) out.webTools = normalizeWebTools(layer.webTools);
    if (layer.workspace !== undefined) out.workspace = layer.workspace === null ? null : normalizeWorkspaceAccess(layer.workspace);
    if (layer.sandbox !== undefined) {
      const { environment, instanceType, idleTimeoutSeconds, prewarm } = splitSandboxInput(layer.sandbox);
      out.sandbox = normalizeSandboxEnvironment(environment);
      out.instanceType = instanceType;
      out.vmIdleTimeoutS = idleTimeoutSeconds as number | null;
      out.vmPrewarm = prewarm;
    }
  }
  if (out.instanceType) out.instanceType = normalizeInstanceType(out.instanceType, env);
  // Validated against the size the agent's VMs will run at: a bigger size costs more per idle second, so idles less.
  if (out.vmIdleTimeoutS !== undefined) out.vmIdleTimeoutS = normalizeVmIdleTimeout(out.vmIdleTimeoutS, effectiveVmSize(out.instanceType, env));
  return out;
}

/**
 * `delegate.maxParallel` bounds for concurrent in-flight `delegate` child runs per parent agent:
 *
 * - Default 16:
 *   1. Busy-agent headroom: Free tier allows 50 busy agents and Tier 1 allows 250 (`tenant/runtime.ts`).
 *      1 parent + 16 children = 17 slots, leaving room for 2-3 concurrent parents on Free and >14 on Tier 1
 *      without immediately hitting `429 concurrency_limit_exceeded`.
 *   2. Shared-lineage commit latency: measured on prod (`swarm-feasibility.md` M2), 10 concurrent writers on one
 *      `CamelfsLineageDO` committed at p50 168 ms / p95 222 ms and 25 at p50 252 ms / p95 339 ms; 16 stays in the
 *      flat latency knee when parallel children use bash/files on branches of the parent's lineage.
 *   3. Fan-out latency vs. spend overshoot: 4x faster than the retired v1 default of 4 (20 items in 2 waves instead
 *      of 5) while bounding worst-case parallel spend overshoot before the first child settles and trips the 2x
 *      runaway backstop (`RUNAWAY_SPEND_FACTOR = 2`, #1511).
 *   4. DO/Worker subrequests: ~130 subrequests per wave (~1.3% of Cloudflare's 10,000 paid subrequest limit).
 *
 * - Max 100 (range 1–100):
 *   1. Measured on prod (`~/camelrun-reports/swarms/progress.md`): 100 parallel `tools.delegate` calls completed
 *      100/100 in 7.53 s on one `TenantDO` (~800-1,000 Worker subrequests, <10% of the 10,000 subrequest cap).
 *   2. Stays at 40% of Tier 1's 250 busy-agent cap and well under `TenantDO`'s 1,000 req/s soft limit.
 *   3. Above 100 simultaneous children from a single parent DO, one wave's subrequests and single-lineage commit
 *      contention become disproportionate; larger swarms should use dedicated batch fan-out or multiple coordinators.
 */
export const DELEGATE_MAX_PARALLEL_DEFAULT = 16;
export const DELEGATE_MAX_PARALLEL_MIN = 1;
export const DELEGATE_MAX_PARALLEL_MAX = 100;

/** Validates `delegate` config (`{ maxParallel?, defaultBranch? }`) or `null` (clears back to defaults). */
export function normalizeDelegateConfig(raw: unknown): DelegateConfig | null {
  if (raw === null) return null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ApiError(400, "invalid_request", "`delegate` must be an object like { \"maxParallel\": 16 }, or null");
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (key !== "maxParallel" && key !== "defaultBranch") {
      throw new ApiError(400, "invalid_request", `Unknown field \`delegate.${key}\``);
    }
  }
  const out: DelegateConfig = {};
  const maxParallel = obj.maxParallel;
  if (maxParallel !== undefined && maxParallel !== null) {
    if (
      typeof maxParallel !== "number" ||
      !Number.isInteger(maxParallel) ||
      maxParallel < DELEGATE_MAX_PARALLEL_MIN ||
      maxParallel > DELEGATE_MAX_PARALLEL_MAX
    ) {
      throw new ApiError(
        400,
        "invalid_request",
        `\`delegate.maxParallel\` must be an integer between ${DELEGATE_MAX_PARALLEL_MIN} and ${DELEGATE_MAX_PARALLEL_MAX}`,
      );
    }
    out.maxParallel = maxParallel;
  }
  const defaultBranch = obj.defaultBranch;
  if (defaultBranch !== undefined && defaultBranch !== null) {
    if (defaultBranch !== "new" && defaultBranch !== "shared") {
      throw new ApiError(400, "invalid_request", "`delegate.defaultBranch` must be 'new' or 'shared'");
    }
    out.defaultBranch = defaultBranch;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** Effective `delegate.maxParallel` for an agent config (default 16, clamped to 1–100). */
export function resolveDelegateMaxParallel(cfg: Pick<AgentConfig, "delegate"> | undefined): number {
  const configured = cfg?.delegate?.maxParallel;
  if (typeof configured !== "number" || !Number.isFinite(configured)) {
    return DELEGATE_MAX_PARALLEL_DEFAULT;
  }
  return Math.max(DELEGATE_MAX_PARALLEL_MIN, Math.min(DELEGATE_MAX_PARALLEL_MAX, Math.floor(configured)));
}

/** `history`: `{ enabled?: boolean }` or `null` (the default: on). Anything else is a 400. */
export function normalizeHistoryConfig(raw: unknown): { enabled: boolean } {
  if (raw === null) return { enabled: true };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ApiError(400, "invalid_request", "`history` must be an object like { \"enabled\": false }, or null");
  }
  const enabled = (raw as { enabled?: unknown }).enabled;
  if (enabled !== undefined && typeof enabled !== "boolean") {
    throw new ApiError(400, "invalid_request", "`history.enabled` must be a boolean");
  }
  return { enabled: enabled !== false };
}

/** `memoryStores`: up to 8 store ids or `{ storeId, access?, instructions? }`; `null` or `[]` clears them. */
export function normalizeMemoryStoreBindings(raw: unknown): AgentMemoryStoreBinding[] {
  return normalizeStoreBindings(raw, "memory");
}

/** `historyStores`: up to 8 store ids or `{ storeId, access? }` (`read_write` default, or `read_only`); `null` or `[]` clears them. */
export function normalizeHistoryStoreBindings(raw: unknown): AgentHistoryStoreBinding[] {
  return normalizeStoreBindings(raw, "history");
}

function normalizeStoreBindings(raw: unknown, kind: "memory" | "history"): AgentMemoryStoreBinding[] {
  const pattern = kind === "memory"
    ? /^(?:memstore_[A-Za-z0-9]{1,64}|agent:[A-Za-z0-9._:-]{1,128})$/
    : /^hist_[A-Za-z0-9]{1,64}$/;
  if (raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 8) {
    throw new ApiError(400, "invalid_request", `\`${kind}Stores\` must be an array of at most 8 ${kind} store bindings, or null`);
  }
  const seen = new Set<string>();
  const out: AgentMemoryStoreBinding[] = [];
  for (const item of raw) {
    let storeId: string;
    let access: "read_write" | "read_only" = "read_write";
    let instructions: string | undefined;
    if (typeof item === "string") {
      storeId = item.trim();
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      const o = item as Record<string, unknown>;
      if (typeof o.storeId !== "string") {
        throw new ApiError(400, "invalid_request", `\`${kind}Stores[].storeId\` must be a string`);
      }
      storeId = o.storeId.trim();
      if (o.access !== undefined && o.access !== null) {
        if (o.access !== "read_write" && o.access !== "read_only") {
          throw new ApiError(400, "invalid_request", `\`${kind}Stores[].access\` must be 'read_write' or 'read_only'`);
        }
        access = o.access;
      }
      if (kind === "memory" && o.instructions !== undefined && o.instructions !== null) {
        if (typeof o.instructions !== "string" || o.instructions.length > 4096) {
          throw new ApiError(400, "invalid_request", `\`${kind}Stores[].instructions\` must be a string of at most 4,096 characters`);
        }
        if (o.instructions.trim()) instructions = o.instructions;
      }
    } else {
      throw new ApiError(400, "invalid_request", `\`${kind}Stores\` entries must be store id strings or \`{ storeId, access?${kind === "memory" ? ", instructions?" : ""} }\` objects`);
    }
    if (!pattern.test(storeId)) {
      throw new ApiError(400, "invalid_request", `Invalid ${kind} store id '${storeId.slice(0, 64)}'`);
    }
    if (seen.has(storeId)) {
      throw new ApiError(400, "invalid_request", `Duplicate ${kind} store id '${storeId}'`);
    }
    seen.add(storeId);
    out.push({ storeId, access, ...(instructions ? { instructions } : {}) });
  }
  return out;
}
