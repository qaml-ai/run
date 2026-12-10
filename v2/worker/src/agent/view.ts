/**
 * Shared Response-free projection for `GET /v2/agents/:idOrKey` and Hosted MCP `get_agent` / `configure_agent`.
 */
import type { AgentDO } from "../agent-do.ts";
import { sandboxEnvironmentStatus } from "../camelfs/environments.ts";
import { redactAgentConfigFields } from "../lib/redact.ts";
import { sandboxBuildSpec } from "../lib/sandbox-env.ts";
import { effectiveVmSize } from "../lib/vm-size.ts";
import type { Env, RpcStub } from "../types.ts";

export interface ReadAgentViewOptions {
  defaultModel?: string;
  includeOperatorSecrets?: boolean;
}

/**
 * Reads an agent's public state and normalizes `model` ("camelrun/default" when following default),
 * `sandbox` (including effective `instanceType`, `idleTimeoutSeconds`, `prewarm`), and `sandboxStatus`,
 * with secrets redacted (unless `includeOperatorSecrets` is true for X-Admin-Key operators).
 */
export async function readAgentView(
  env: Env,
  stub: RpcStub<AgentDO>,
  opts: ReadAgentViewOptions = {},
): Promise<Record<string, unknown>> {
  // MCP and webhook tool headers are write-only: agent tokens with agent:read are handed to browsers.
  const { followsDefault, ...state } = await stub.getState(opts.defaultModel);
  // Bound credentials' placeholders (`egressSecrets`) are stripped from every read; an operator (admin key) sees them.
  const operatorView = opts.includeOperatorSecrets && state.egressSecrets?.length
    ? { egressSecrets: state.egressSecrets }
    : {};
  const buildSpec = sandboxBuildSpec(state.sandbox);
  const sandboxStatus = buildSpec
    ? (await sandboxEnvironmentStatus(env, state.tenantId, buildSpec, state.network).catch(() => null)) ?? { state: "pending" }
    : undefined;
  const { instanceType, vmIdleTimeoutS, vmPrewarm, ...rest } = state;
  return {
    ...redactAgentConfigFields({
      ...rest,
      model: followsDefault ? "camelrun/default" : state.model,
      // The environment and the instance type the agent's VMs start at (the default when it names none), plus the idle
      // window and prewarm mode when explicitly set (lib/vm-idle.ts, lib/vm-prewarm.ts).
      sandbox: {
        ...(state.sandbox ?? {}),
        instanceType: effectiveVmSize(instanceType, env),
        ...(vmIdleTimeoutS ? { idleTimeoutSeconds: vmIdleTimeoutS } : {}),
        ...(vmPrewarm ? { prewarm: vmPrewarm } : {}),
      },
      ...(sandboxStatus ? { sandboxStatus } : {}),
    }),
    ...operatorView,
  };
}
