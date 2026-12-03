/**
 * Sandbox instance types: the size of an agent's workspace VM (`sandbox.instanceType` on the API,
 * `AgentConfig.instanceType` stored), and what VM time costs at each size.
 *
 * A size is a Cloudflare Containers named instance type, passed to `ctx.container.start({ instance })` when the VM's
 * container starts. Every camelRun container class uses the `durable_object` scheduling policy, under which the
 * instance type is chosen per start (developers.cloudflare.com/containers/platform/limits, 2026-11-30), so one
 * container class and one image serve every size: no class, binding or migration per size.
 *
 * | instance type | vCPU | memory | disk  |
 * | ------------- | ---- | ------ | ----- |
 * | `standard-1`  | 1/2  | 4 GiB  | 8 GB  | (the cheaper option)
 * | `standard-2`  | 1    | 6 GiB  | 12 GB | (the default)
 * | `standard-3`  | 2    | 8 GiB  | 16 GB |
 * | `standard-4`  | 4    | 12 GiB | 20 GB |
 *
 * `lite` (1/16 vCPU, 256 MiB) and `basic` (1/4 vCPU, 1 GiB) are not offered: the workspace's writable upper layer is a
 * 512 MiB tmpfs, which they cannot hold beside the daemon and a command.
 *
 * The default is the deployment's `CAMELFS_CONTAINER_INSTANCE` (`standard-2` in production, and when unset). An agent
 * that names no size, or names the default, stores none and follows the deployment's default. The lineage DO resolves
 * it when a VM boots and binds the container to it by name (the VM row's `size_key` always names the size, and an
 * exec reports it as `instanceType`, which is what VM time is billed at), so a VM booted at an earlier default is
 * replaced, never reused as the new one. Another size than the default is a sandbox policy (lib/sandbox-policy.ts):
 * the agent's object, the lineage DO and the container DO confirm it, and a VM that cannot is refused
 * (`503 sandbox_policy_unconfirmed`), never started at another size.
 *
 * A deployment applies other sizes only with `CAMELFS_VM_SIZES=on` (Cloudflare Containers). Elsewhere (a local or
 * self-hosted daemon, one fixed machine) only the default runs, and another size is `501 instance_type_unsupported`.
 * There the default is the size the operator declares in `CAMELFS_CONTAINER_INSTANCE`: the self-host configs declare
 * `standard-1`, the size their container is (`instance_type`); a local daemon override runs on the developer's
 * machine and is reported and billed as that declared size.
 *
 * Price: VM time is billed at Cloudflare's own cost for the size, with no margin (`vmUsdPerSecond`).
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ConfigError, InternalDefectError, toApiError, ValidationError } from "../effect/errors.ts";
import type { Env } from "../types.ts";

export const VM_SIZES = ["standard-1", "standard-2", "standard-3", "standard-4"] as const;
export const VmSizeSchema = Schema.Literals(VM_SIZES);
export type VmSize = typeof VmSizeSchema.Type;
export const isVmSize = Schema.is(VmSizeSchema);
const decodeVmSize = Schema.decodeUnknownEffect(VmSizeSchema);

/** The size VMs start at when an agent names none, unless the deployment's `CAMELFS_CONTAINER_INSTANCE` says otherwise. */
export const DEFAULT_VM_SIZE: VmSize = "standard-2";

export interface VmInstanceSpec {
  /** Provisioned vCPU. */
  vcpu: number;
  memoryGib: number;
  diskGb: number;
}

/** Cloudflare's named instance types (developers.cloudflare.com/containers/platform/limits, updated 2026-11-30). */
export const VM_SIZE_SPECS: Record<VmSize, VmInstanceSpec> = {
  "standard-1": { vcpu: 0.5, memoryGib: 4, diskGb: 8 },
  "standard-2": { vcpu: 1, memoryGib: 6, diskGb: 12 },
  "standard-3": { vcpu: 2, memoryGib: 8, diskGb: 16 },
  "standard-4": { vcpu: 4, memoryGib: 12, diskGb: 20 },
};

/**
 * Cloudflare Containers' published rates on the Workers Paid plan (developers.cloudflare.com/containers/platform/pricing,
 * page modified 2026-11-13), USD:
 * - vCPU $0.000020 per vCPU-second, billed on **active** use;
 * - memory $0.0000025 per GiB-second, billed on provisioned memory;
 * - disk $0.00000007 per GB-second, billed on provisioned disk;
 * - no per-container or per-instance fee.
 * The monthly included amounts (375 vCPU-minutes, 25 GiB-hours, 200 GB-hours) are camelRun's account's, not passed on.
 */
export const CF_CONTAINER_RATES = {
  vcpuSecondUsd: 0.00002,
  memoryGibSecondUsd: 0.0000025,
  diskGbSecondUsd: 0.00000007,
  pricingPageDate: "2026-11-13",
} as const;

/**
 * VM time for one second at `size`, USD: Cloudflare's cost with no margin,
 *
 *   vcpu × $0.000020 + memoryGib × $0.0000025 + diskGb × $0.00000007
 *
 * CPU is priced at the **provisioned** vCPU. Cloudflare bills vCPU only while it is in use, and camelRun sees a
 * command's wall time, not its CPU time, so this rate is an upper bound on Cloudflare's cost for that second (a command
 * that waits on the network costs Cloudflare less). Rounded to 12 decimals to drop float noise: standard-1 is
 * $0.00002056, standard-2 $0.00003584, standard-3 $0.00006112, standard-4 $0.0001114.
 */
export function vmUsdPerSecond(size: VmSize): number {
  const spec = VM_SIZE_SPECS[size];
  const r = CF_CONTAINER_RATES;
  return Number((spec.vcpu * r.vcpuSecondUsd + spec.memoryGib * r.memoryGibSecondUsd + spec.diskGb * r.diskGbSecondUsd).toFixed(12));
}

type DefaultSizeEnv = Pick<Env, "CAMELFS_CONTAINER_INSTANCE">;
type SizesEnv = Pick<Env, "CAMELFS_VM_SIZES" | "CAMELFS_CONTAINER_URL" | "CAMELFS_CONTAINER_DO" | "CAMELFS_TEST_HOOKS">;

export const deploymentVmSizeEffect = Effect.fn("VmSize.deploymentDefault")((env: DefaultSizeEnv) => {
  const v = env.CAMELFS_CONTAINER_INSTANCE || DEFAULT_VM_SIZE;
  return decodeVmSize(v).pipe(Effect.mapError(() => new ConfigError({
    code: "instance_type_misconfigured",
    message: `CAMELFS_CONTAINER_INSTANCE '${v}' is not one of ${VM_SIZES.join(", ")}`,
  })));
});

/** The deployment's default size (`CAMELFS_CONTAINER_INSTANCE`, else `standard-1`); another value is a config error. */
export function deploymentVmSize(env: DefaultSizeEnv): VmSize {
  return Effect.runSync(deploymentVmSizeEffect(env).pipe(Effect.mapError(toApiError)));
}

/** The size an agent's VMs run at: its own, else the deployment's. */
export function effectiveVmSize(size: VmSize | null | undefined, env: DefaultSizeEnv): VmSize {
  return size ?? deploymentVmSize(env);
}

export const normalizeInstanceTypeEffect = Effect.fn("VmSize.normalize")(function*(
  raw: unknown,
  env: DefaultSizeEnv & SizesEnv,
  field = "sandbox.instanceType",
) {
  if (raw == null) return null;
  const defaultSize = yield* deploymentVmSizeEffect(env);
  const size = yield* decodeVmSize(raw).pipe(Effect.mapError(() => new ValidationError({
    code: "invalid_instance_type",
    message: `\`${field}\` must be one of ${VM_SIZES.join(", ")}, or null for the default (${defaultSize})`,
  })));
  if (size === defaultSize) return null;
  yield* assertVmSizesSupportedEffect(env);
  return size;
});

/**
 * Validates `sandbox.instanceType` on an agent upsert: one of `VM_SIZES`, or null/absent for the deployment's default.
 * The default itself is stored as null (it needs no policy), and any other size is `501` where sizes are off.
 */
export function normalizeInstanceType(raw: unknown, env: DefaultSizeEnv & SizesEnv, field = "sandbox.instanceType"): VmSize | null {
  return Effect.runSync(normalizeInstanceTypeEffect(raw, env, field).pipe(Effect.mapError(toApiError)));
}

/**
 * Whether this deployment starts VMs at a chosen size (`CAMELFS_VM_SIZES=on`, Cloudflare Containers only). A local
 * daemon override (`CAMELFS_CONTAINER_URL`) is one fixed machine; only the E2E suite (`CAMELFS_TEST_HOOKS=true`) lets
 * it bind and confirm a size, so the policy, VM replacement and per-size billing run end to end without resizing it.
 */
export function vmSizesSupported(env: SizesEnv): boolean {
  if (env.CAMELFS_VM_SIZES !== "on" || !env.CAMELFS_CONTAINER_DO) return false;
  return !env.CAMELFS_CONTAINER_URL || env.CAMELFS_TEST_HOOKS === "true";
}

export const assertVmSizesSupportedEffect = Effect.fn("VmSize.assertSupported")(function*(env: SizesEnv) {
  if (!vmSizesSupported(env)) {
    const message = "This camelRun deployment runs every workspace VM at its one instance type (choosing another needs Cloudflare Containers with CAMELFS_VM_SIZES=on)";
    return yield* new InternalDefectError({
      code: "instance_type_unsupported", legacyStatus: 501, message, cause: new Error(message),
    });
  }
});

export function assertVmSizesSupported(env: SizesEnv): void {
  Effect.runSync(assertVmSizesSupportedEffect(env).pipe(Effect.mapError(toApiError)));
}

/** The policy key of a stored size ("" for none: the deployment's default). */
export function vmSizeKey(size: VmSize | null | undefined): string {
  return size ?? "";
}

/** What `ctx.container.start({ instance })` gets: the VM's own size, else the deployment's. */
export function vmStartInstance(size: VmSize | null, env: DefaultSizeEnv): VmSize {
  return effectiveVmSize(size, env);
}
