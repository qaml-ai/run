/**
 * The self-host entry: the camelRun Worker plus the stand-ins a runtime outside Cloudflare may lack.
 * See `docs/operations/self-host.md`.
 *
 * - `AiShim` and `BrowserShim` (`shims.ts`): bind them as `AI` and `BROWSER`, as service bindings back into this
 *   Worker's own entrypoints. `BrowserShimSessionDO` (`browser-sessions.ts`, bound as `BROWSER_SHIM_SESSIONS`) keeps
 *   the BrowserShim's Chromium sessions.
 * - `R2ShimDO` (`r2-shim.ts`): plain workerd has no R2. With the var
 *   `R2_SHIM_BUCKETS="MEDIA_BUCKET=media,CAMELFS_BUCKET=camelfs"` and the SQLite DO binding `R2_SHIM`, every handler
 *   and Durable Object gets those bindings from the shim. A runtime with real R2 (wrangler dev, celld, Cloudflare)
 *   keeps its own: the shim only fills names that are absent, and without `R2_SHIM` the env passes through unchanged.
 */
import app, * as runtime from "../worker/src/index.ts";
import type { Env, QueueMessagePayload } from "../worker/src/types.ts";
import { R2ShimBucket, R2ShimDO } from "./r2-shim.ts";

type ShimEnv = Env & { R2_SHIM?: DurableObjectNamespace<R2ShimDO>; R2_SHIM_BUCKETS?: string };

const patched = new WeakMap<object, Env>();

export function withSelfHostShims<E extends object>(env: E): E {
  const source = env as unknown as ShimEnv;
  if (!source.R2_SHIM || !source.R2_SHIM_BUCKETS) return env;
  const cached = patched.get(env);
  if (cached) return cached as unknown as E;
  const out: Record<string, unknown> = { ...(env as Record<string, unknown>) };
  for (const pair of source.R2_SHIM_BUCKETS.split(",").map((s) => s.trim()).filter(Boolean)) {
    const [binding, bucket] = pair.split("=").map((s) => s.trim());
    if (!binding || !bucket) throw new Error(`R2_SHIM_BUCKETS entry "${pair}" must be BINDING=bucket`);
    if (out[binding]) continue;
    out[binding] = new R2ShimBucket(source.R2_SHIM, bucket);
  }
  patched.set(env, out as unknown as Env);
  return out as unknown as E;
}

// Each class keeps the runtime's behaviour; only the env it stores differs.
export class TenantDO extends runtime.TenantDO {
  constructor(ctx: DurableObjectState, env: Env) { super(ctx, withSelfHostShims(env)); }
}
export class AgentDO extends runtime.AgentDO {
  constructor(ctx: DurableObjectState, env: Env) { super(ctx, withSelfHostShims(env)); }
}
export class ChannelDO extends runtime.ChannelDO {
  constructor(ctx: DurableObjectState, env: Env) { super(ctx, withSelfHostShims(env)); }
}
export class VoiceCallDO extends runtime.VoiceCallDO {
  constructor(ctx: DurableObjectState, env: Env) { super(ctx, withSelfHostShims(env)); }
}
export class CamelfsLineageDO extends runtime.CamelfsLineageDO {
  constructor(ctx: DurableObjectState, env: Env) { super(ctx, withSelfHostShims(env)); }
}
export class CamelfsContainerDO extends runtime.CamelfsContainerDO {
  constructor(ctx: DurableObjectState, env: Env) { super(ctx, withSelfHostShims(env)); }
}
export class SignupGuardDO extends runtime.SignupGuardDO {
  constructor(ctx: DurableObjectState, env: Env) { super(ctx, withSelfHostShims(env)); }
}
export class AgentCoreDO extends runtime.AgentCoreDO {
  constructor(ctx: DurableObjectState, env: Env) { super(ctx, withSelfHostShims(env)); }
}
export class CamelfsBlobGateway extends runtime.CamelfsBlobGateway {
  constructor(ctx: ExecutionContext<{ containerId: string }>, env: Env) { super(ctx, withSelfHostShims(env)); }
}
// The agent-deletion Workflow (worker/src/agent-deletion.ts). Runs where the runtime has Workflows (wrangler dev,
// a Cloudflare deploy); plain workerd has none, and deletion answers 503 workflows_not_configured there.
export class AgentDeletionWorkflow extends runtime.AgentDeletionWorkflow {
  constructor(ctx: ExecutionContext, env: Env) { super(ctx, withSelfHostShims(env)); }
}
export { R2ShimDO };
export { AiShim, BrowserShim } from "./shims.ts";
export { BrowserShimSessionDO } from "./browser-sessions.ts";
// The ops rollup Workflow, for a runtime with Workflows and D1 (docs/operations/self-host.md#ops-reports).
export { OpsRollupWorkflow } from "../worker/src/ops-rollup-workflow.ts";

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return app.fetch(request, withSelfHostShims(env), ctx);
  },
  queue(batch: MessageBatch<QueueMessagePayload>, env: Env, ctx: ExecutionContext) {
    return app.queue(batch, withSelfHostShims(env), ctx);
  },
  email(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext) {
    return app.email(message, withSelfHostShims(env), ctx);
  },
} satisfies ExportedHandler<Env, QueueMessagePayload>;
