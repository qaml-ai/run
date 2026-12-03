import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { publicHostnames } from "../../../shared/public-hosts.ts";
import { DURABLE_TASK_ENGINES } from "../lib/durable-task.ts";
import { isProductionRuntime } from "../lib/runtime-env.ts";
import type { Env } from "../types.ts";

export const workerConfigProvider = (env: Env) => ConfigProvider.fromUnknown(env);

export class WorkerEnv extends Context.Service<WorkerEnv, Env>()("camelrun/WorkerEnv") {}

const defaultModel = "azure/gpt-6-luna";
const engine = Schema.Trim.pipe(Schema.decodeTo(Schema.Literals(DURABLE_TASK_ENGINES)));
const runtimeConfig = Config.all({
  defaultModel: Config.String("DEFAULT_MODEL").pipe(Config.withDefault(defaultModel)),
  isProduction: Config.all({
    CAMELFS_BACKEND: Config.String("CAMELFS_BACKEND").pipe(Config.withDefault("")),
    STRIPE_MODE: Config.String("STRIPE_MODE").pipe(Config.withDefault("")),
  }).pipe(Config.map(isProductionRuntime)),
  publicHostnames: Config.String("PUBLIC_HOSTNAMES").pipe(
    Config.withDefault(""),
    Config.map((PUBLIC_HOSTNAMES) => publicHostnames({ PUBLIC_HOSTNAMES })),
  ),
  durableTaskEngine: Config.schema(Schema.UndefinedOr(engine), "DURABLE_TASK_ENGINE"),
  adminSecret: Config.Redacted("ADMIN_SECRET").pipe(Config.option, Config.map(Option.getOrUndefined)),
});

export class RuntimeConfig extends Context.Service<RuntimeConfig, Config.Success<typeof runtimeConfig>>()(
  "camelrun/RuntimeConfig",
) {
  static readonly layer = Layer.effect(this)(runtimeConfig);

  static testLayer(overrides: Partial<RuntimeConfig["Service"]> = {}) {
    return Layer.succeed(this)({
      defaultModel,
      isProduction: false,
      publicHostnames: [],
      durableTaskEngine: undefined,
      adminSecret: undefined,
      ...overrides,
    });
  }
}
