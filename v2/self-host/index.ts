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
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpBody, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import app, * as runtime from "../worker/src/index.ts";
import type { Env, QueueMessagePayload } from "../worker/src/types.ts";
import { R2ShimBucket, R2ShimDO } from "./r2-shim.ts";
import { registerDurableWorkflows } from "../worker/src/lib/durable-task.ts";

type ShimEnv = Env & { R2_SHIM?: DurableObjectNamespace<R2ShimDO>; R2_SHIM_BUCKETS?: string };

const patched = new WeakMap<object, Env>();
const bucketMappings = Config.String("R2_SHIM_BUCKETS");

export function withSelfHostShims<E extends object>(env: E): E {
  const source = env as unknown as ShimEnv;
  if (!source.R2_SHIM || !source.R2_SHIM_BUCKETS) return env;
  const cached = patched.get(env);
  if (cached) return cached as unknown as E;
  const out: Record<string, unknown> = { ...(env as Record<string, unknown>) };
  const mappings = Effect.runSync(bucketMappings.parse(ConfigProvider.fromUnknown({ R2_SHIM_BUCKETS: source.R2_SHIM_BUCKETS })));
  for (const pair of mappings.split(",").map((s) => s.trim()).filter(Boolean)) {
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
// Durable tasks (worker/src/lib/durable-task.ts). The self-host configs select DURABLE_TASK_ENGINE=durable_object:
// each instance runs in a DurableTaskDO (bound as DURABLE_TASK_DO), which constructs the classes registered below.
// The same classes run on Cloudflare Workflows for a deploy that selects cloudflare_workflows and binds them.
export { DurableTaskDO } from "../worker/src/lib/durable-task-do.ts";
// The agent-deletion task (worker/src/agent-deletion.ts).
export class AgentDeletionWorkflow extends runtime.AgentDeletionWorkflow {
  constructor(ctx: ExecutionContext, env: Env) { super(ctx, withSelfHostShims(env)); }
}
export class OpenAIAutomationWorkflow extends runtime.OpenAIAutomationWorkflow {
  constructor(ctx: ExecutionContext, env: Env) { super(ctx, withSelfHostShims(env)); }
}
export class AbuseStopWorkflow extends runtime.AbuseStopWorkflow {
  constructor(ctx: ExecutionContext, env: Env) { super(ctx, withSelfHostShims(env)); }
}
export class AbuseUnsuspendWorkflow extends runtime.AbuseUnsuspendWorkflow {
  constructor(ctx: ExecutionContext, env: Env) { super(ctx, withSelfHostShims(env)); }
}
export { R2ShimDO };
export { AiShim, BrowserShim } from "./shims.ts";
export { BrowserShimSessionDO } from "./browser-sessions.ts";
// The ops rollup task, for a runtime with D1 (docs/operations/self-host.md#ops-reports).
export { OpsRollupWorkflow } from "../worker/src/ops-rollup-workflow.ts";
// The durable_object engine runs these classes (the runtime registered its own; these add the self-host env).
registerDurableWorkflows({
  agent_deletion: AgentDeletionWorkflow, openai_automation: OpenAIAutomationWorkflow,
  abuse_stop: AbuseStopWorkflow, abuse_unsuspend: AbuseUnsuspendWorkflow,
});

class SelfHostRequest extends Context.Service<SelfHostRequest, {
  env: Env;
  ctx: ExecutionContext;
  nativeResponse?: Response;
}>()("camelrun/SelfHostRequest") {}

const forward = HttpRouter.middleware((next) => Effect.gen(function* () {
  const { source } = yield* HttpServerRequest.HttpServerRequest;
  if (!(source instanceof Request)) return yield* next;
  const state = yield* SelfHostRequest;
  const response = yield* Effect.promise(async () => app.fetch(source, state.env, state.ctx));
  if (response.status === 101 || response.headers.has("set-cookie")) {
    // Preserve workerd WebSockets and Set-Cookie fields across the proxy boundary.
    state.nativeResponse = response;
    return HttpServerResponse.empty();
  }
  const converted = HttpServerResponse.fromWeb(response);
  return response.body
    ? HttpServerResponse.setBodyKeepHeaders(converted, HttpBody.raw(response.body))
    : converted;
}), { global: true });
const { handler } = HttpRouter.toWebHandler(forward, { disableLogger: true });

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const state: SelfHostRequest["Service"] = { env: withSelfHostShims(env), ctx };
    const response = await handler(request, Context.make(SelfHostRequest, state));
    return state.nativeResponse ?? response;
  },
  queue(batch: MessageBatch<QueueMessagePayload>, env: Env, ctx: ExecutionContext) {
    return app.queue(batch, withSelfHostShims(env), ctx);
  },
  email(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext) {
    return app.email(message, withSelfHostShims(env), ctx);
  },
} satisfies ExportedHandler<Env, QueueMessagePayload>;
