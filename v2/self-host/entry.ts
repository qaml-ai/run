/**
 * Self-host entry for the camelRun v2 API Worker on plain workerd (no wrangler, no miniflare).
 *
 * It re-exports the production Worker unchanged, except that every handler and every Durable
 * Object gets an env whose missing R2 bindings are filled by `R2ShimDO` (plain workerd has no R2
 * implementation of its own; miniflare and celld supply one). A runtime that binds real R2, such
 * as celld or Cloudflare, keeps its own binding: the shim only fills names that are absent.
 *
 * Configure with the var `R2_SHIM_BUCKETS="MEDIA_BUCKET=media,CAMELFS_BUCKET=camelfs"` and the DO
 * binding `R2_SHIM` (class `R2ShimDO`, SQLite). See v2/self-host/workerd/.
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
export { R2ShimDO };

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return app.fetch(request, withSelfHostShims(env), ctx);
  },
  queue(batch: MessageBatch<QueueMessagePayload>, env: Env, ctx: ExecutionContext) {
    return app.queue(batch, withSelfHostShims(env), ctx);
  },
} satisfies ExportedHandler<Env, QueueMessagePayload>;
