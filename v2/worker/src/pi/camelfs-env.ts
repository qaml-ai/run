import { Buffer } from "node:buffer";
import type { Context } from "@earendil-works/chord/context";
import {
  err,
  ExecutionError,
  FileError,
  LineScanner,
  ok,
  type BinaryReader,
  type DirReader,
  type ExecutionEnv,
  type FileInfo,
  type FileListEntry,
  type FileListing,
  type FileWatcher,
  type ListFilesOptions,
  type Result,
  type ShellExecOptions,
  type ShellExecResult,
  type TextLineReader,
} from "@earendil-works/pi-durable/env";
import type { ImageLimits, ImageProcessor, PreparedImage } from "@earendil-works/pi-durable/tools";
import {
  CamelFsClient,
  defaultVmIdleTimeoutS,
  useCloudflareCamelfsBackend,
  type CamelFsClientEnv,
  type CamelFsLsResponse,
  type CamelFsReadResponse,
  type CamelFsTmpListing,
  type CamelFsTmpOp,
  type CamelFsVmExecRequest,
  type CamelFsVmExecResult,
  type CamelFsVmInfo,
  type CamelFsWriteRequest,
  type CamelFsWriteResponse,
} from "../camelfs.ts";
import { parsePatchArgs, type Hunk } from "./apply-patch-parser.ts";
import { PatchApplyError, planPatch } from "./apply-patch.ts";
import { normalizeRelPath } from "../camelfs/objects.ts";
import { createKeyedSerializer } from "../lib/reliable.ts";
import { createFileWriter } from "./write-repo.ts";
import { randomId } from "../crypto.ts";
import { imageHeader, imageIntact } from "../lib/image-header.ts";
import { type NetworkPolicy } from "../lib/network-policy.ts";
import { isPreNativeBindingRejection, vmEgressKey, type EgressSecretBinding } from "../lib/egress-secrets.ts";
import { assertSandboxPolicyConfirmed, sandboxPolicyKey, sandboxPolicyKeys } from "../lib/sandbox-policy.ts";
import { deploymentVmSize, isVmSize, VM_SIZES, vmSizeKey, type VmSize } from "../lib/vm-size.ts";
import { sandboxServicesKey, type SandboxService } from "../lib/sandbox-env.ts";

/**
 * The instance type a command's VM time is billed at: the one the lineage reports its VM ran at. An external camelfsd
 * (`CAMELFS_BACKEND=http`, one fixed machine) reports none and is billed at the deployment's default. A Cloudflare
 * lineage reports it from this release on; one still on older code (Durable Objects update lazily, up to a day) is
 * billed at the cheapest size, so a VM booted before the default changed is never billed above what it cost.
 */
export function billedInstanceType(
  execRes: { instanceType?: unknown },
  size: VmSize | null | undefined,
  env: CamelFsClientEnv,
): VmSize {
  if (isVmSize(execRes.instanceType)) return execRes.instanceType;
  // An agent's own size is confirmed by the lineage (sizeKey) before any command, so a reporting lineage ran it.
  if (size) return size;
  if (!useCloudflareCamelfsBackend(env)) return deploymentVmSize(env);
  console.warn(JSON.stringify({ event: "vm_billed_unreported_instance_type", billedAt: VM_SIZES[0] }));
  return VM_SIZES[0];
}
import type { SkillRecord } from "../skills.ts";
import { assertWorkspaceWritable, deniesRemove, deniesWrite, hasWorkspacePolicy, isRestricted, workspaceAccessKey, type WorkspaceAccess } from "../lib/workspace-access.ts";
import { ApiError, extractApiError, type Env, type VmBootSource } from "../types.ts";
import { heredocTimeoutHint } from "./bash-heredoc.ts";
import { vmBootSourceOf } from "./run-speed.ts";

/** Longest bash command the platform runs (matches camelfs/lineage-do.ts MAX_EXEC_TIMEOUT_S); bounds what a model can ask for. */
const MAX_VM_EXEC_TIMEOUT_S = 1170;

export function vmExecTimeoutS(timeout?: number): number {
  return timeout ? Math.min(Math.ceil(timeout), MAX_VM_EXEC_TIMEOUT_S) : 60;
}

const INLINE_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");

function base64ByteLength(rawByteLength: number): number {
  return Math.ceil(rawByteLength / 3) * 4;
}

/**
 * Lightweight `ImageProcessor` backed by Cloudflare's native `env.IMAGES` binding
 * and our zero-WASM image header parser (avoids pulling 1.8 MiB `photon_rs_bg.wasm`).
 */
export function createCloudflareImageProcessor(images?: ImagesBinding): ImageProcessor {
  return {
    async prepare(
      bytes: Uint8Array,
      mimeType: string,
      limits: ImageLimits,
    ): Promise<PreparedImage | undefined> {
      const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const header = imageHeader(buf);
      const isInline = INLINE_IMAGE_TYPES.has(mimeType);

      if (
        isInline &&
        header &&
        header.width > 0 &&
        header.height > 0 &&
        header.mimeType === mimeType &&
        imageIntact(buf, header.mimeType) &&
        header.width <= limits.maxWidth &&
        header.height <= limits.maxHeight &&
        base64ByteLength(bytes.byteLength) <= limits.maxBytes
      ) {
        return {
          data: buf.toString("base64"),
          mimeType,
        };
      }

      if (!images) return undefined;

      for (const quality of [80, 65, 50]) {
        try {
          const source = new Blob([new Uint8Array(bytes)]).stream();
          const transformed = await images
            .input(source)
            .transform({
              width: limits.maxWidth,
              height: limits.maxHeight,
              fit: "scale-down",
            })
            .output({
              format: "image/jpeg",
              quality,
              anim: false,
            });
          const res = transformed.response();
          if (!res.ok) continue;
          const outBytes = Buffer.from(await res.arrayBuffer());
          if (base64ByteLength(outBytes.byteLength) > limits.maxBytes) continue;
          const outHeader = imageHeader(outBytes);
          if (!outHeader || outHeader.width <= 0 || outHeader.height <= 0) continue;

          const resized =
            header && (header.width !== outHeader.width || header.height !== outHeader.height)
              ? {
                  from: { width: header.width, height: header.height },
                  to: { width: outHeader.width, height: outHeader.height },
                }
              : undefined;

          return {
            data: outBytes.toString("base64"),
            mimeType: outHeader.mimeType,
            ...(resized ? { resized } : {}),
            ...(outHeader.mimeType !== mimeType ? { convertedFrom: mimeType } : {}),
          };
        } catch {
          return undefined;
        }
      }

      return undefined;
    },
  };
}

/** Narrow CamelFS client surface used by `CamelFsExecutionEnv` (injectable for unit tests). */
export interface CamelFsClientLike {
  listRefs?: CamelFsClient["listRefs"];
  read(
    lineage: string,
    params: { at?: string; path: string; offset?: number; limit?: number },
  ): Promise<CamelFsReadResponse>;
  write(lineage: string, req: CamelFsWriteRequest): Promise<CamelFsWriteResponse>;
  ls(
    lineage: string,
    params?: { at?: string; path?: string; recursive?: boolean | number; glob?: string },
  ): Promise<CamelFsLsResponse>;
  ensureVm(req: {
    lineage: string;
    ref: string;
    holder: string;
    vcpus?: number;
    memoryMiB?: number;
    idleTimeoutS?: number;
    leaseS?: number;
    env?: Record<string, string>;
    network?: NetworkPolicy;
    access?: WorkspaceAccess;
    environment?: { envKey: string; snapshotId: string };
    size?: VmSize;
    egressSecrets?: EgressSecretBinding[];
    requestedIdleTimeoutS?: number;
    services?: SandboxService[];
    servicesKey?: string;
  }): Promise<CamelFsVmInfo>;
  listVmTmp?: CamelFsClient["listVmTmp"];
  readVmTmp?(lineage: string, params: { ref?: string; path: string; offset?: number; limit?: number }): Promise<CamelFsReadResponse | null>;
  writeVmTmp?(lineage: string, params: { ref?: string; vmId?: string; ops: CamelFsTmpOp[] }): Promise<{ applied: boolean }>;
  execVm(vmId: string, lineage: string, req: CamelFsVmExecRequest): Promise<CamelFsVmExecResult>;
  /** Throws when the backend cannot limit a VM's network (see `CamelFsClient.assertCanLimitNetwork`). */
  assertCanLimitNetwork?(): void;
}

export interface TmpScratchEntry {
  dirty?: boolean;
  kind: "file" | "directory";
  bytes: Uint8Array;
  mtimeMs: number;
}

export interface CamelFsExecutionEnvOptions {
  env: CamelFsClientEnv & Pick<Env, "MEDIA_BUCKET" | "IMAGES">;
  tenantId: string;
  agentId: string;
  /** Optional commit/ref override for read operations. */
  at?: string;
  onReadCommit?: (commit: string) => void;
  ensureRepo: () => Promise<{ repoId: string; lineage: string; branch: string }>;
  /**
   * The lineage and branch a VM boots on, without waiting for the repository record (a new agent's own lineage, its
   * empty workspace): a boot runs while the repository is recorded, and only what commits waits for `ensureRepo`.
   * Absent: `ensureRepo`.
   */
  ensureLineage?: () => Promise<{ lineage: string; branch: string }>;
  /** The agent's current network policy; bash runs only in a VM booted under it. */
  getNetwork?: () => NetworkPolicy | undefined;
  /** The agent's vault environment variables (`lib/egress-secrets.ts`); bash runs only in a VM booted with them. */
  getEgressSecrets?: () => EgressSecretBinding[] | undefined;
  /**
   * The agent's read-only workspace policy. bash runs only in a VM mounted under it (the container enforces it for
   * everything the command runs); the file tools here refuse writes to read-only paths with `workspace_read_only`.
   */
  getWorkspaceAccess?: () => WorkspaceAccess | undefined;
  getBuiltinTools?: () => readonly string[] | undefined;
  /**
   * The ready environment bash boots from (lib/sandbox-env.ts), resolved per command: waits for a pending build and
   * throws on a failed one, never falls back to the bare image. Absent or resolving to null: the bare image.
   */
  resolveEnvironment?: () => Promise<{ envKey: string; snapshotId: string } | null>;
  /**
   * The agent's instance type (lib/vm-size.ts), read per command; absent: the deployment's default. A VM booted at
   * another size is not reused: the next command syncs and replaces it.
   */
  getInstanceType?: () => VmSize | undefined;
  /**
   * The agent's idle window in seconds (`sandbox.idleTimeoutSeconds`, lib/vm-idle.ts), read per command; absent: the
   * deployment's default for the account. Not part of the VM's policy: a running VM is reused, and a boot or reuse
   * raises its window (never lowers it).
   */
  getIdleTimeoutS?: () => number | undefined;
  /** The agent's background services (`sandbox.services`), started with every VM it boots. */
  getServices?: () => SandboxService[] | undefined;
  getResolvedSkills?: () => Promise<SkillRecord[]>;
  /** Optional pre-built or mocked CamelFS client (defaults to `new CamelFsClient(env, tenantId)`). */
  client?: CamelFsClientLike;
  writeFile?: ReturnType<typeof createFileWriter>;
  hasLiveVmSession?: () => boolean;
  /** Optional shared `/tmp` scratch store persisted across tool invocations within a DO isolate. */
  tmpEntries?: Map<string, TmpScratchEntry>;
  onFilesChanged?: (files: string[]) => void;
  onRepoCommit?: (repoId: string, commit: string) => void | Promise<void>;
  /** The cached VM for `(lineage, branch)`, only when it was booted under `policyKey` (`sandboxPolicyKey`). */
  getVmSession?: (branch: string, policyKey: string, lineage: string) => { vmId: string; leaseExpiresAt: number } | null;
  saveVmSession?: (branch: string, vmId: string, leaseExpiresAt: number, policyKey: string, lineage: string) => void;
  clearVmSession?: (branch: string, vmId: string) => void;
  isRunAborted?: () => boolean;
  /** A bash command is about to be dispatched for up to timeoutS (keeps the run's concurrency lease alive). */
  onVmExecStart?: (timeoutS: number) => void;
  /** A command's billable VM time and the instance type it is billed at (`billedInstanceType`). */
  onVmBillableMs?: (billableMs: number, size: VmSize) => void;
  /** A command waited for its environment's build and/or a VM boot before it ran (RunUsage.environmentWaitMs, vmBootMs). */
  onVmWait?: (wait: { environmentWaitMs: number; bootMs: number }) => void;
  /** A command's workspace checkpoint, after the command itself (RunUsage.vmCommitMs, vmCommitPhasesMs). */
  onVmCommit?: (timing: Record<string, number>) => void;
  /** A command has its VM: how it got it (RunUsage.vmBootSource; `vmBootSourceOf`). Called for every command. */
  onVmReady?: (bootSource: VmBootSource) => void;
  /**
   * Awaited before a command looks for its VM: a prewarm in flight (`prewarmCamelFsVm`) finishes first and saves its VM
   * session, so the command runs on that VM instead of booting a second one. Never rejects.
   */
  awaitVmPrewarm?: () => Promise<void>;
  /**
   * How the last prewarm got its VM, once (then null): the first command on a prewarmed VM reports that boot as its
   * own boot source (RunUsage.vmBootSource), not `warm`.
   */
  takePrewarmBootSource?: () => VmBootSource | null;
  /** A boot or reuse answered how long the VM stays up after a command (CamelFsVmInfo.activeIdleTimeoutS). */
  onVmActiveIdle?: (activeIdleTimeoutS: number) => void;
  /** Latest checkpoint pending/skipped state from a sandbox command (`commit.pending`, `commit.skipped`). */
  onCommitState?: (state: { pending: boolean; skipped?: Array<{ path: string; size: number; limit?: number }> }) => void;
  /** Optional deterministic execId for an idempotent single-command env (e.g. a run's verify step). */
  execId?: string;
}

export interface VmBootRequest {
  network: NetworkPolicy | undefined;
  egressSecrets: EgressSecretBinding[];
  access: WorkspaceAccess | undefined;
  requestedIdleTimeoutS?: number;
  size: VmSize | null;
  servicesKey: string;
  vmAccess: Record<string, unknown>;
  policy: ReturnType<typeof sandboxPolicyKeys>;
  policyKey: string;
}

/**
 * Builds the VM boot request and expected sandbox policy keys (`network`, `access`, `environment`, `size`,
 * `egressSecrets`, `services`). Shared by agent sandboxes and swarm GitHub import VMs (M4).
 */
export function buildVmBootRequest(params: {
  network?: NetworkPolicy | null;
  egressSecrets?: EgressSecretBinding[];
  access?: WorkspaceAccess | null;
  size?: VmSize | null;
  environment?: { envKey: string; snapshotId: string } | null;
  requestedIdleTimeoutS?: number | null;
  services?: SandboxService[];
}): VmBootRequest {
  const network = params.network ?? undefined;
  const egressSecrets = params.egressSecrets ?? [];
  const access = params.access ?? undefined;
  const size = params.size ?? null;
  const requestedIdleTimeoutS = params.requestedIdleTimeoutS ?? undefined;
  const services = params.services ?? [];
  const servicesKey = sandboxServicesKey(services);
  const vmAccess = {
    ...(requestedIdleTimeoutS ? { requestedIdleTimeoutS } : {}),
    ...(services.length ? { services, servicesKey } : {}),
    ...(hasWorkspacePolicy(access) ? { access } : {}),
    ...(params.environment ? { environment: params.environment } : {}),
    ...(size ? { size } : {}),
    ...(egressSecrets.length ? { egressSecrets } : {}),
  };
  const policy = sandboxPolicyKeys(network, access, params.environment?.envKey, vmSizeKey(size), egressSecrets, servicesKey);
  return { network, egressSecrets, access, requestedIdleTimeoutS, size, servicesKey, vmAccess, policy, policyKey: sandboxPolicyKey(policy) };
}

/**
 * The VM a command needs under the agent's current settings: what to boot it with, and the policy it must be confirmed
 * under (a cached VM is reused only when it was booted under the same `policyKey`). Shared by a command and a prewarm,
 * so a prewarmed VM is the one the command would have booted.
 */
function vmRequestFor(opts: CamelFsExecutionEnvOptions, environment: { envKey: string; snapshotId: string } | null): VmBootRequest {
  return buildVmBootRequest({
    network: opts.getNetwork?.(),
    egressSecrets: opts.getEgressSecrets?.(),
    access: opts.getWorkspaceAccess?.(),
    size: opts.getInstanceType?.() ?? null,
    requestedIdleTimeoutS: opts.getIdleTimeoutS?.(),
    services: opts.getServices?.(),
    environment,
  });
}

/**
 * Boots or reuses a VM via `cfs.ensureVm` and confirms that the lineage DO + container applied the full sandbox policy
 * (network egress, workspace access, rootUsers, environment, instance type, vault bindings, services). Refuses
 * pre-native-binding lineages with `503 sandbox_policy_unconfirmed`.
 */
export async function bootConfirmedVm(
  cfs: CamelFsClientLike,
  params: {
    lineage: string;
    ref: string;
    holder: string;
    leaseS?: number;
    idleTimeoutS?: number;
    req: VmBootRequest;
    where?: string;
  },
): Promise<{ vm: CamelFsVmInfo; bootMs: number }> {
  const { req } = params;
  if (req.network || req.egressSecrets.length) cfs.assertCanLimitNetwork?.();
  const bootStartedAt = Date.now();
  let vm: CamelFsVmInfo;
  try {
    vm = await cfs.ensureVm({
      lineage: params.lineage,
      ref: params.ref,
      holder: params.holder,
      leaseS: params.leaseS ?? 600,
      ...(params.idleTimeoutS !== undefined ? { idleTimeoutS: params.idleTimeoutS } : {}),
      ...(req.network ? { network: req.network } : {}),
      ...req.vmAccess,
    });
  } catch (err) {
    // A CamelfsLineageDO on code from before native credentials refuses a `v2` binding: retryable, like a policy it
    // did not confirm, never a 400 (and never a VM without the binding).
    if (isPreNativeBindingRejection(err)) {
      throw new ApiError(503, "sandbox_policy_unconfirmed", "The workspace VM's object runs code from before native credentials; refused rather than run without them. Retry: a rollout may be in progress");
    }
    throw err;
  }
  const bootMs = Date.now() - bootStartedAt;
  assertSandboxPolicyConfirmed(params.where ?? "the workspace VM", req.policy, vm);
  return { vm, bootMs };
}

/** Seconds a prewarmed VM nobody has run a command on stays up (the first command raises it to the usual idle timeout). */
export const PREWARM_IDLE_TIMEOUT_S = 30;

/** A prewarmed VM's idle timeout: PREWARM_IDLE_TIMEOUT_S, or the deployment's own when that is shorter. */
export function prewarmIdleTimeoutS(env: CamelFsClientEnv): number {
  return Math.min(PREWARM_IDLE_TIMEOUT_S, defaultVmIdleTimeoutS(env));
}

async function bootAndSaveVm(
  cfs: CamelFsClientLike,
  opts: CamelFsExecutionEnvOptions,
  lineage: string,
  branch: string,
  req: VmBootRequest,
  idleTimeoutS?: number,
): Promise<{ vm: CamelFsVmInfo; bootMs: number }> {
  const { vm, bootMs } = await bootConfirmedVm(cfs, {
    lineage,
    ref: branch,
    holder: opts.agentId,
    leaseS: 600,
    ...(idleTimeoutS !== undefined ? { idleTimeoutS } : {}),
    req,
    where: "the workspace VM",
  });
  opts.saveVmSession?.(branch, vm.vmId, vm.leaseExpiresAt, req.policyKey, lineage);
  if (vm.activeIdleTimeoutS) opts.onVmActiveIdle?.(vm.activeIdleTimeoutS);
  return { vm, bootMs };
}

/**
 * Whether an `execVm` error means the cached VM id is gone on this lineage so clearing `vm_session` and booting fresh
 * once is safe. Matches `410 vm_stopped` / `vm_lost` and a `404 not_found` naming the missing VM id (never a 404 for a
 * missing lineage, ref, path or blob).
 */
function isMissingVmExecError(apiErr: { status: number; code: string; message: string }, vmId: string): boolean {
  if (apiErr.status === 410) {
    return apiErr.code === "vm_stopped" || apiErr.code === "vm_lost";
  }
  if (apiErr.status === 404 && apiErr.code === "not_found") {
    return (Boolean(vmId) && apiErr.message.includes(vmId)) || /^vm\s+not\s+found$/i.test(apiErr.message.trim());
  }
  return false;
}

/**
 * Boots the VM the agent's next command would boot, ahead of it (a run's first model call, a new agent's upsert), and
 * saves its session for that command. `environment` is the ready one or null: the caller waits for a pending build
 * first (prewarmVm). The VM's idle timeout is PREWARM_IDLE_TIMEOUT_S until a
 * command runs on it. Returns what it did, for the caller's log; throws what the boot threw.
 */
export async function prewarmCamelFsVm(
  opts: CamelFsExecutionEnvOptions,
  environment: { envKey: string; snapshotId: string } | null,
): Promise<{ vmId: string; reused: boolean; repoMs: number; bootMs: number }> {
  const cfs: CamelFsClientLike = opts.client ?? new CamelFsClient(opts.env, opts.tenantId);
  const req = vmRequestFor(opts, environment);
  if (req.network || req.egressSecrets.length) cfs.assertCanLimitNetwork?.();
  const startedAt = Date.now();
  // The lineage only: the repository record is the first commit's to wait for, not the boot's.
  const { lineage, branch } = await (opts.ensureLineage ?? opts.ensureRepo)();
  const repoMs = Date.now() - startedAt;
  // Always asked: a saved session can outlive its VM (the reaper stopped it), and the lineage reuses a running one.
  const { vm: booted, bootMs } = await bootAndSaveVm(cfs, opts, lineage, branch, req, prewarmIdleTimeoutS(opts.env));
  return { vmId: booted.vmId, reused: booted.reused ?? false, repoMs, bootMs };
}


const WORKSPACE_ROOT = "/workspace";
const SKILLS_ROOT = "/.skills";
const TMP_ROOT = "/tmp";
const DIRECTORY_ERROR = "is_directory";

function toTmpRelativePath(path: string) {
  return path.slice("/tmp/".length);
}

function decodeCamelReadBytes(res: CamelFsReadResponse) {
  return res.base64 !== null ? new Uint8Array(Buffer.from(res.base64, "base64"))
    : res.content !== null ? encoder.encode(res.content) : new Uint8Array(0);
}

function tmpPut(path: string, bytes: Uint8Array): CamelFsTmpOp {
  return { kind: "put", path: toTmpRelativePath(path), mode: 0o644, base64: Buffer.from(bytes).toString("base64") };
}

export function tmpScratch(
  tmpEntries: Map<string, TmpScratchEntry>,
  resolveLineage: NonNullable<CamelFsExecutionEnvOptions["ensureLineage"]>,
  hasLiveVm?: () => boolean,
) {
  const ensureTmpParentDirs = (canonicalPath: string, includeSelf = false) => {
    const parts = canonicalPath.split("/").filter(Boolean);
    let cur = "";
    const now = Date.now();
    if (!includeSelf) parts.pop();
    for (let i = 0; i < parts.length; i++) {
      cur += `/${parts[i]}`;
      if (!tmpEntries.has(cur)) {
        tmpEntries.set(cur, { kind: "directory", bytes: new Uint8Array(0), mtimeMs: now });
      }
    }
  };

  async function apply(cfs: CamelFsClientLike, op: () => CamelFsTmpOp) {
    if (!hasLiveVm?.() || !cfs.writeVmTmp) return false;
    const { lineage, branch } = await resolveLineage();
    return (await cfs.writeVmTmp(lineage, { ref: branch, ops: [op()] })).applied;
  }

  function directory(path: string, message = `'${path}' is a directory`) {
    return new ApiError(400, DIRECTORY_ERROR, message);
  }

  async function read(cfs: CamelFsClientLike, path: string): Promise<TmpScratchEntry> {
    if (path === TMP_ROOT) throw directory(path);
    let entry = tmpEntries.get(path);
    if (!entry?.dirty && hasLiveVm?.() && cfs.readVmTmp) {
      const { lineage, branch } = await resolveLineage();
      try {
        const res = await cfs.readVmTmp(lineage, { ref: branch, path: toTmpRelativePath(path) });
        if (res) return { kind: "file", bytes: decodeCamelReadBytes(res), mtimeMs: Date.now() };
      } catch (error) {
        if (extractApiError(error)?.status !== 404) throw error;
        entry = undefined;
      }
    }
    if (!entry) throw new ApiError(404, "not_found", `File '${path}' not found (note: /tmp is ephemeral and cleared when the VM stops; use /workspace for persistent files)`);
    if (entry.kind === "directory") throw directory(path);
    return entry;
  }

  async function write(cfs: CamelFsClientLike, path: string, bytes: Uint8Array, spill = false) {
    if (path === TMP_ROOT) throw directory(path, "Cannot write directly to /tmp");
    if (!spill && await apply(cfs, () => tmpPut(path, bytes))) {
      tmpEntries.delete(path);
    } else {
      ensureTmpParentDirs(path);
      tmpEntries.set(path, { kind: "file", bytes, mtimeMs: Date.now(), dirty: true });
    }
  }

  async function list(cfs: CamelFsClientLike, dir: string, recursive: boolean, maxEntries = 50_000): Promise<CamelFsTmpListing> {
    const prefix = dir + "/";
    const entries: CamelFsTmpListing["entries"] = [];
    for (const [key, entry] of tmpEntries) {
      if (!key.startsWith(prefix)) continue;
      const path = key.slice(prefix.length);
      if (!path || (!recursive && path.includes("/"))) continue;
      if (entries.length >= maxEntries) return { entries, truncated: true };
      entries.push({ path, kind: entry.kind, size: entry.bytes.length });
    }
    if (hasLiveVm?.() && cfs.listVmTmp) {
      const { lineage, branch } = await resolveLineage();
      try {
        const live = await cfs.listVmTmp(lineage, { ref: branch, path: toTmpRelativePath(dir), recursive, maxEntries });
        if (live) {
          for (const item of live.entries) {
            if (tmpEntries.has(prefix + item.path)) continue;
            if (entries.length >= maxEntries) return { entries, truncated: true };
            entries.push(item);
          }
          return { entries, truncated: live.truncated };
        }
      } catch (error) {
        // Missing directory, older daemon, or a VM that stopped since the last exec.
        const status = extractApiError(error)?.status;
        if (status !== 404 && status !== 405 && status !== 410) throw error;
      }
    }
    return { entries, truncated: false };
  }

  async function ls(cfs: CamelFsClientLike, dir: string, recursive: boolean, glob?: RegExp) {
    const { entries, truncated } = await list(cfs, dir, recursive);
    return {
      entries: entries.filter(({ path }) => !glob || glob.test(path) || glob.test(dir + "/" + path))
        .map(({ path, kind, size }) => ({ path: dir + "/" + path, type: kind === "directory" ? "dir" : "file", size })),
      truncated,
    };
  }
  async function remove(cfs: CamelFsClientLike, path: string) {
    let applied = false;
    try {
      applied = await apply(cfs, () => ({ kind: "delete", path: toTmpRelativePath(path) }));
    } catch (error) {
      if (extractApiError(error)?.status !== 404) throw error;
    }
    return tmpEntries.delete(path) || applied;
  }
  return { read, write, list, ls, remove, ensureTmpParentDirs };
}

function tmpError(error: unknown, path: string) {
  const api = extractApiError(error);
  return new FileError(api?.status === 404 ? "not_found" : api?.status === 400 || api?.code === DIRECTORY_ERROR
    ? DIRECTORY_ERROR : "unknown", error instanceof Error ? error.message : String(error), path);
}

function posixNormalize(raw: string): string {
  const cleaned = raw.replace(/\\/g, "/");
  const isAbs = cleaned.startsWith("/");
  const segments: string[] = [];
  for (const part of cleaned.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (segments.length > 0) segments.pop();
    } else {
      segments.push(part);
    }
  }
  return (isAbs ? "/" : "") + segments.join("/");
}

/**
 * Resolves any user/tool path against `cwd` into one of three canonical namespaces:
 * - `/.skills` or `/.skills/<slug>/...` (read-only virtual R2 skills)
 * - `/tmp/...` (ephemeral in-memory scratch for codemode/bash output spills)
 * - `/workspace` or `/workspace/<repo-rel-path>` (CamelFS repository tree)
 */
export function resolveCamelEnvPath(rawPath: string, cwd = WORKSPACE_ROOT): string {
  const trimmed = rawPath.trim().replace(/\\/g, "/");
  if (!trimmed) return posixNormalize(cwd) || WORKSPACE_ROOT;

  if (trimmed === ".skills" || trimmed.startsWith(".skills/")) {
    return posixNormalize(`/${trimmed}`);
  }
  if (trimmed === "/.skills" || trimmed.startsWith("/.skills/")) {
    return posixNormalize(trimmed);
  }
  if (trimmed === "/workspace/.skills" || trimmed.startsWith("/workspace/.skills/")) {
    return posixNormalize(trimmed.slice("/workspace".length));
  }
  if (trimmed === "/bot/.skills" || trimmed.startsWith("/bot/.skills/")) {
    return posixNormalize(trimmed.slice("/bot".length));
  }
  if (trimmed === "/tmp" || trimmed.startsWith("/tmp/")) {
    return posixNormalize(trimmed);
  }
  if (trimmed === "/bot" || trimmed.startsWith("/bot/")) {
    const rest = trimmed.slice("/bot".length);
    return posixNormalize(`${WORKSPACE_ROOT}${rest}`);
  }
  if (trimmed === WORKSPACE_ROOT || trimmed.startsWith(`${WORKSPACE_ROOT}/`)) {
    return posixNormalize(trimmed);
  }

  if (trimmed.startsWith("/")) {
    // Treat bare absolute paths like `/src/app.ts` as repo paths under `/workspace`
    return posixNormalize(`${WORKSPACE_ROOT}${trimmed}`);
  }

  const base = posixNormalize(cwd) || WORKSPACE_ROOT;
  return posixNormalize(`${base}/${trimmed}`);
}

export function isVirtualSkillsPath(canonicalPath: string): boolean {
  return canonicalPath === SKILLS_ROOT || canonicalPath.startsWith(`${SKILLS_ROOT}/`);
}

export function isTempScratchPath(canonicalPath: string): boolean {
  return canonicalPath === TMP_ROOT || canonicalPath.startsWith(`${TMP_ROOT}/`);
}

// Pi's per-file queue is private. Take the same outer locks around edit/write and the
// complete patch read-modify-write, in a stable order even for overlapping patches.
const codingMutations = createKeyedSerializer();
export function withCodingMutations<T>(env: ExecutionEnv, paths: string[], execute: () => Promise<T>): Promise<T> {
  const sorted = [...new Set(paths)].sort();
  const next = (i: number): Promise<T> => i === sorted.length ? execute()
    : codingMutations.run(env.id + "\0" + sorted[i], () => next(i + 1));
  return next(0);
}

function patchPath(raw: string, cwd: string): string {
  const path = raw.trim().replaceAll("\\", "/");
  const full = resolveCamelEnvPath(path, cwd);
  // A patch is one repository commit. Scratch and virtual files cannot participate.
  // camelFS trims the relative name again. Do not let that alias a different staged path.
  if (path.includes("\0") || path.split("/").includes("..") ||
      (path.startsWith("/") && !/^\/(workspace|bot)\//.test(path)) ||
      !full.startsWith("/workspace/") || /^\/workspace\/\s/.test(full) || isVirtualSkillsPath(resolveCamelEnvPath(full))) {
    const scratchHint = isTempScratchPath(path) ? " Use write or bash for /tmp scratch files." : "";
    throw new Error(
      `Invalid patch path '${raw}': apply_patch only changes repository files under /workspace. ` +
      "Use a path relative to the workspace root (src/app.ts) or an absolute path under /workspace (/workspace/src/app.ts)." +
      scratchHint,
    );
  }
  return normalizeRelPath(full, false);
}

// Codex core's handlers/apply_patch.rs reports parsing and verification failures to the model.
function patchVerificationError(error: unknown) {
  return new Error(`apply_patch verification failed: ${error instanceof Error ? error.message : error}`);
}

async function preparePatch(
  cfs: CamelFsClientLike, lineage: string, at: string, hunks: Hunk[],
  resolve: (path: string) => string, context: Context,
) {
  const modes = new Map<string, number>();
  const absolute = (path: string) => `/workspace/${path}`;
  // A pinned read returns a symlink's target text without its type. Check metadata
  // first, including for destinations where we never need to decode the contents.
  const stat = async (path: string): Promise<"file" | "dir" | undefined> => {
    context.abortSignal?.throwIfAborted();
    try {
      const { entries } = await cfs.ls(lineage, { at, path });
      const entry = entries[0];
      if (entry && (entry.path !== path || entry.type === "dir")) return "dir";
      if (entry?.type === "symlink") throw new Error(`Refusing to patch symbolic link ${absolute(path)}`);
      if (entry) modes.set(path, entry.mode);
      return entry?.type;
    } catch (error) {
      if (extractApiError(error)?.status !== 404) throw error;
    }
  };
  const plan = await planPatch(hunks, resolve, async (path, kind) => {
    const prefix = kind === "delete" ? "Failed to read" : "Failed to read file to update";
    const type = await stat(path);
    if (!type) return undefined;
    if (type === "dir") throw new Error(`${prefix} ${absolute(path)}: Is a directory (os error 21)`);
    context.abortSignal?.throwIfAborted();
    let file: CamelFsReadResponse;
    try {
      file = await cfs.read(lineage, { at, path });
    } catch (error) {
      if (extractApiError(error)?.status !== 404) throw error;
      return undefined;
    }
    modes.set(path, file.mode);
    // Codex read_file_text accepts any valid UTF-8, including NUL (sent as base64
    // by camelFS). Preserve the BOM and refuse a known lossy text conversion.
    if (file.content != null) {
      const bytes = Buffer.byteLength(file.content);
      if (file.size === bytes) return file.content;
      if (file.size === bytes + 3) return "\uFEFF" + file.content;
    }
    if (file.base64 != null) {
      try {
        return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(decodeCamelReadBytes(file));
      } catch {
        throw new Error(`${prefix} ${absolute(path)}: invalid UTF-8 in camelFS blob`);
      }
    }
    throw new Error(`${prefix} ${absolute(path)}: camelFS returned a different UTF-8 byte count`);
  }, absolute, stat).catch(error => {
    if (error instanceof PatchApplyError || extractApiError(error) || context.abortSignal?.aborted) throw error;
    throw patchVerificationError(error);
  });
  const puts = [];
  const deletes = [];
  for (const [path, content] of plan.changes) {
    if (content === null) {
      deletes.push(path);
      continue;
    }
    // A delete followed by a create must not carry over the old executable bit.
    puts.push({ path, content, mode: plan.recreated.has(path) ? 0o644 : modes.get(path) ?? 0o644 });
  }
  return { puts, deletes, summary: plan.summary };
}

function toRepoRelativePath(canonicalPath: string): string {
  if (canonicalPath === WORKSPACE_ROOT) return "";
  if (canonicalPath.startsWith(`${WORKSPACE_ROOT}/`)) {
    return canonicalPath.slice(`${WORKSPACE_ROOT}/`.length);
  }
  return canonicalPath.replace(/^\/+/, "");
}

function basenameOf(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  return idx >= 0 ? trimmed.slice(idx + 1) || "/" : trimmed || "/";
}

interface LoadedFile {
  bytes: Uint8Array;
  mtimeMs: number;
  name: string;
}

function createInMemoryBinaryReader(path: string, loaded: LoadedFile): BinaryReader {
  const { bytes, mtimeMs, name } = loaded;
  const infoValue: FileInfo = {
    name,
    path,
    kind: "file",
    size: bytes.byteLength,
    mtimeMs,
  };

  return {
    async info(_context: Context): Promise<Result<FileInfo, FileError>> {
      return ok(infoValue);
    },
    async read(offset: number, length: number, _context: Context): Promise<Result<Uint8Array, FileError>> {
      const start = Math.max(0, Math.min(bytes.byteLength, offset));
      const end = Math.max(start, Math.min(bytes.byteLength, start + Math.max(0, length)));
      return ok(bytes.subarray(start, end));
    },
    async scanLines(
      options: { startLine: number; endLine?: number },
      _context: Context,
    ): Promise<Result<ReturnType<LineScanner["finish"]>, FileError>> {
      const scanner = new LineScanner(options.startLine, options.endLine);
      scanner.push(bytes);
      return ok(scanner.finish());
    },
    async close(_context: Context): Promise<void> {},
  };
}

function unsupported<T>(op: string): Promise<Result<T, FileError>> {
  return Promise.resolve(err(new FileError("not_supported", `${op} is not supported on CamelFS`)));
}

export interface CamelFsExecutionEnv extends ExecutionEnv {
  applyPatch(patch: string, context: Context): Promise<string>;
}

/**
 * Full `@earendil-works/pi-durable/env` `ExecutionEnv` over:
 * 1. CamelFS repository workspace (`/workspace/...`)
 * 2. Read-only virtual R2 skills (`/.skills/...`)
 * 3. Ephemeral scratch (`/tmp/...`) for codemode & bash output spills
 * 4. Firecracker session VM execution (`exec`) with `vm_stopped` (410) auto-retry & billing callback
 */
export function createCamelFsExecutionEnv(opts: CamelFsExecutionEnvOptions): CamelFsExecutionEnv {
  const cfs: CamelFsClientLike = opts.client ?? new CamelFsClient(opts.env, opts.tenantId);
  let repoInfoPromise: Promise<{ repoId: string; lineage: string; branch: string }> | null = null;
  let cwd = WORKSPACE_ROOT;

  // Ephemeral `/tmp/...` scratch store (shared across tool calls when provided by PiAgentEngine)
  const tmpEntries = opts.tmpEntries ?? new Map<string, TmpScratchEntry>();
  if (!tmpEntries.has(TMP_ROOT)) {
    tmpEntries.set(TMP_ROOT, { kind: "directory", bytes: new Uint8Array(0), mtimeMs: Date.now() });
  }

  const spillPaths = new Set<string>();
  const spillDirs = new Set<string>();
  const resolveLineage = () => (opts.ensureLineage ?? opts.ensureRepo)();
  const hasLiveVm = () => Boolean(opts.hasLiveVmSession?.());
  const scratch = tmpScratch(tmpEntries, resolveLineage, hasLiveVm);
  const collectDirtyTmpOps = () => {
    const entries = [...tmpEntries].filter(([path, e]) => isTempScratchPath(path) && e.kind === "file" && e.dirty);
    return { entries, ops: entries.map(([path, e]) => tmpPut(path, e.bytes)) };
  };
  const flushDirtyTmpToVm = async (lineage: string, branch: string, vmId?: string) => {
    if (!cfs.writeVmTmp) return null;
    const { entries, ops } = collectDirtyTmpOps();
    if (!ops.length || !(await cfs.writeVmTmp(lineage, { ref: branch, vmId, ops })).applied) return null;
    for (const [path, entry] of entries) if (tmpEntries.get(path) === entry) tmpEntries.delete(path);
    return entries;
  };

  const getRepoInfo = () => {
    repoInfoPromise ??= opts.ensureRepo();
    return repoInfoPromise;
  };

  /** A `workspace_read_only` FileError when the policy refuses changing (or removing) this workspace path. */
  const readOnlyDenial = (canonicalPath: string, removal = false): FileError | null => {
    if (isTempScratchPath(canonicalPath) || isVirtualSkillsPath(canonicalPath)) return null;
    const access = opts.getWorkspaceAccess?.();
    if (!isRestricted(access)) return null;
    const rel = toRepoRelativePath(canonicalPath);
    if (!(removal ? deniesRemove(access, rel) : deniesWrite(access, rel))) return null;
    return new FileError(
      "permission_denied",
      access?.readOnly
        ? `workspace_read_only: the workspace is read-only; write to /tmp instead`
        : `workspace_read_only: '${canonicalPath}' is in a read-only part of the workspace`,
      canonicalPath,
    );
  };

  const getResolvedSkills = opts.getResolvedSkills ?? (async () => []);

  const resolveSkillFile = async (canonicalPath: string): Promise<Result<LoadedFile, FileError>> => {
    if (canonicalPath === SKILLS_ROOT) {
      return err(new FileError("is_directory", "Path refers to virtual skills directory", canonicalPath));
    }
    const rest = canonicalPath.slice(`${SKILLS_ROOT}/`.length).replace(/^\/+/, "");
    if (!rest || rest.includes("..")) {
      return err(new FileError("invalid", `Invalid virtual skill path '${canonicalPath}'`, canonicalPath));
    }

    for (const skill of await getResolvedSkills()) {
      if (
        rest === skill.slug ||
        rest === `${skill.slug}/SKILL.md` ||
        rest.toLowerCase() === `${skill.slug.toLowerCase()}/skill.md`
      ) {
        return ok({
          bytes: encoder.encode(skill.markdown),
          mtimeMs: skill.updatedAt || 1,
          name: "SKILL.md",
        });
      }
      const slugPrefix = `${skill.slug}/`;
      if (rest.startsWith(slugPrefix)) {
        const relFile = rest.slice(slugPrefix.length);
        if (Object.prototype.hasOwnProperty.call(skill.files, relFile)) {
          return ok({
            bytes: encoder.encode(skill.files[relFile]!),
            mtimeMs: skill.updatedAt || 1,
            name: basenameOf(relFile),
          });
        }
      }
    }
    return err(new FileError("not_found", `Skill file '${canonicalPath}' not found`, canonicalPath));
  };

  const listAllVirtualSkillFiles = async (): Promise<Array<{ path: string; size: number; mtimeMs: number }>> => {
    const out: Array<{ path: string; size: number; mtimeMs: number }> = [];
    for (const skill of await getResolvedSkills()) {
      out.push({
        path: `${SKILLS_ROOT}/${skill.slug}/SKILL.md`,
        size: encoder.encode(skill.markdown).byteLength,
        mtimeMs: skill.updatedAt || 1,
      });
      for (const [relFile, content] of Object.entries(skill.files)) {
        out.push({
          path: `${SKILLS_ROOT}/${skill.slug}/${relFile}`,
          size: encoder.encode(content).byteLength,
          mtimeMs: skill.updatedAt || 1,
        });
      }
    }
    return out;
  };

  const loadFileBytes = async (canonicalPath: string): Promise<Result<LoadedFile, FileError>> => {
    if (isVirtualSkillsPath(canonicalPath)) {
      return resolveSkillFile(canonicalPath);
    }

    if (isTempScratchPath(canonicalPath)) {
      try {
        const { bytes, mtimeMs } = await scratch.read(cfs, canonicalPath);
        return ok({ bytes, mtimeMs, name: basenameOf(canonicalPath) });
      } catch (error) {
        return err(tmpError(error, canonicalPath));
      }
    }

    const repoPath = toRepoRelativePath(canonicalPath);
    if (!repoPath) {
      return err(new FileError("is_directory", "Path refers to workspace root", canonicalPath));
    }

    try {
      const { lineage, branch } = await getRepoInfo();
      const res = await cfs.read(lineage, {
        at: opts.at?.trim() || branch,
        path: repoPath,
      });
      opts.onReadCommit?.(res.commit);
      const bytes = decodeCamelReadBytes(res);
      return ok({
        bytes,
        mtimeMs: 1,
        name: basenameOf(repoPath),
      });
    } catch (error) {
      const apiErr = extractApiError(error);
      if (apiErr?.status === 404) {
        return err(new FileError("not_found", apiErr.message, canonicalPath));
      }
      if (apiErr?.code === "is_directory" || apiErr?.status === 400) {
        return err(new FileError("is_directory", apiErr.message, canonicalPath));
      }
      const msg = error instanceof Error ? error.message : String(error);
      return err(new FileError("unknown", msg, canonicalPath, error instanceof Error ? error : undefined));
    }
  };

  const writeFile = opts.writeFile ?? createFileWriter();
  const writeCamelFile = async (
    canonicalPath: string,
    content: string | Uint8Array,
    message?: string,
  ): Promise<Result<void, FileError>> => {
    if (isVirtualSkillsPath(canonicalPath)) {
      return err(
        new FileError(
          "permission_denied",
          `Virtual skills path '${canonicalPath}' is read-only`,
          canonicalPath,
        ),
      );
    }

    if (isTempScratchPath(canonicalPath)) {
      const bytes = new Uint8Array(typeof content === "string" ? encoder.encode(content) : content);
      const spill = spillPaths.has(canonicalPath) || [...spillDirs].some(d => canonicalPath.startsWith(d + "/"));
      try {
        await scratch.write(cfs, canonicalPath, bytes, spill);
        return ok(undefined);
      } catch (error) {
        return err(tmpError(error, canonicalPath));
      }
    }

    const repoPath = toRepoRelativePath(canonicalPath);
    if (!repoPath) {
      return err(new FileError("is_directory", "Cannot write directly to workspace root", canonicalPath));
    }
    const denial = readOnlyDenial(canonicalPath);
    if (denial) return err(denial);

    try {
      const { repoId, lineage, branch } = await getRepoInfo();
      const put =
        typeof content === "string"
          ? { path: repoPath, content, mode: 0o644 }
          : { path: repoPath, base64: Buffer.from(content).toString("base64"), mode: 0o644 };
      await writeFile({
        cfs, repoId, lineage, branch, agentId: opts.agentId,
        onFilesChanged: opts.onFilesChanged, onRepoCommit: opts.onRepoCommit,
      }, [repoPath], () => ({ puts: [put], message: message ?? `write ${repoPath}` }));
      return ok(undefined);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return err(new FileError("unknown", msg, canonicalPath, error instanceof Error ? error : undefined));
    }
  };

  const getFileInfo = async (canonicalPath: string): Promise<Result<FileInfo, FileError>> => {
    if (isVirtualSkillsPath(canonicalPath)) {
      if (canonicalPath === SKILLS_ROOT) {
        return ok({ name: ".skills", path: SKILLS_ROOT, kind: "directory", size: 0, mtimeMs: 1 });
      }
      const loaded = await resolveSkillFile(canonicalPath);
      if (loaded.ok) {
        return ok({
          name: loaded.value.name,
          path: canonicalPath,
          kind: "file",
          size: loaded.value.bytes.byteLength,
          mtimeMs: loaded.value.mtimeMs,
        });
      }
      // Check if it is a virtual directory prefix (e.g. `/.skills/my-skill`)
      const all = await listAllVirtualSkillFiles();
      const dirPrefix = `${canonicalPath}/`;
      if (all.some((f) => f.path.startsWith(dirPrefix))) {
        return ok({
          name: basenameOf(canonicalPath),
          path: canonicalPath,
          kind: "directory",
          size: 0,
          mtimeMs: 1,
        });
      }
      return loaded;
    }

    if (isTempScratchPath(canonicalPath)) {
      const loaded = await loadFileBytes(canonicalPath);
      if (!loaded.ok && loaded.error.code !== DIRECTORY_ERROR) return loaded;
      return ok({ name: basenameOf(canonicalPath), path: canonicalPath, kind: loaded.ok ? "file" : "directory",
        size: loaded.ok ? loaded.value.bytes.byteLength : 0, mtimeMs: loaded.ok ? loaded.value.mtimeMs : 1 });
    }

    if (canonicalPath === WORKSPACE_ROOT) {
      return ok({ name: "workspace", path: WORKSPACE_ROOT, kind: "directory", size: 0, mtimeMs: 1 });
    }

    const loaded = await loadFileBytes(canonicalPath);
    if (loaded.ok) {
      return ok({
        name: loaded.value.name,
        path: canonicalPath,
        kind: "file",
        size: loaded.value.bytes.byteLength,
        mtimeMs: loaded.value.mtimeMs,
      });
    }

    // Check if directory exists in CamelFS
    try {
      const { lineage, branch } = await getRepoInfo();
      const repoPath = toRepoRelativePath(canonicalPath);
      const listing = await cfs.ls(lineage, {
        at: opts.at?.trim() || branch,
        path: repoPath,
        recursive: false,
      });
      if (listing.entries.length > 0) {
        return ok({
          name: basenameOf(canonicalPath),
          path: canonicalPath,
          kind: "directory",
          size: 0,
          mtimeMs: 1,
        });
      }
    } catch {
      // fall through to original error
    }

    return loaded;
  };

  const envObj: CamelFsExecutionEnv = {
    async applyPatch(patch, context) {
      let args;
      try {
        args = parsePatchArgs(patch);
      } catch (error) {
        throw patchVerificationError(error);
      }
      const { hunks, environmentId } = args;
      if (environmentId && environmentId !== envObj.id) throw new Error(`unknown turn environment id \`${environmentId}\``);
      if (!hunks.length) throw new Error("No files were modified.");
      // An explicit grant covers the whole patch. A model using patch in place of edit
      // can only perform operations the agent could already do with its file tools.
      const checkTools = () => {
        const allowed = opts.getBuiltinTools?.();
        if (!allowed || allowed.includes("apply_patch")) return;
        const requireTool = (name: string) => {
          if (!allowed.includes(name)) throw new ApiError(403, "tool_not_enabled", name + " is disabled by builtinTools");
        };
        requireTool("edit");
        for (const h of hunks) {
          if (h.kind === "add" || h.moveTo) requireTool("write");
          if (h.kind === "delete" || h.moveTo) requireTool("delete_file");
        }
      };
      checkTools();
      const base = cwd;
      const resolve = (path: string) => patchPath(path, base);
      // Refuse a protected source or destination before provisioning the repo or reading any files.
      // Check again against the final batch in case policy changed while we waited.
      const target = (raw: string, removing = false) => {
        const path = resolve(raw);
        const denial = readOnlyDenial(`/workspace/${path}`, removing);
        if (denial) throw denial;
        return path;
      };
      const checkPaths = () => hunks.flatMap(h => h.moveTo
        ? [target(h.path, true), target(h.moveTo)]
        : [target(h.path, h.kind === "delete")]);
      const paths = checkPaths();
      return withCodingMutations(envObj, paths.map(p => `/workspace/${p}`), async () => {
        context.abortSignal?.throwIfAborted();
        const repo = await getRepoInfo();
        const { branch, lineage } = repo;
        let summary = "";
        await writeFile({
          cfs, ...repo, agentId: opts.agentId,
          onFilesChanged: opts.onFilesChanged, onRepoCommit: opts.onRepoCommit,
        }, paths, async () => {
          // Pin every read (including absence checks) and reject a stale plan if bash or another writer intervenes.
          const refs = await cfs.listRefs?.(lineage, branch);
          const expectedCommit = refs?.refs.find(ref => ref.name === branch)?.commit;
          if (!expectedCommit) throw new Error(`Branch '${branch}' not found`);
          const { puts, deletes, summary: output } = await preparePatch(cfs, lineage, expectedCommit, hunks, resolve, context);
          checkTools();
          checkPaths(); // The final batch can omit intermediate moves and deletes.
          assertWorkspaceWritable(opts.getWorkspaceAccess?.(), { puts, deletes });
          context.abortSignal?.throwIfAborted();
          summary = output;
          if (!puts.length && !deletes.length) return null;
          return { puts, deletes, expectedCommit, message: "apply_patch" };
        });
        return summary;
      });
    },
    id: `camelfs:${opts.tenantId}:${opts.agentId}`,
    get cwd() {
      return cwd;
    },
    set cwd(next: string) {
      cwd = resolveCamelEnvPath(next, WORKSPACE_ROOT);
    },

    async absolutePath(path: string, _context: Context): Promise<Result<string, FileError>> {
      return ok(resolveCamelEnvPath(path, cwd));
    },

    async canonicalPath(path: string, _context: Context): Promise<Result<string, FileError>> {
      return ok(resolveCamelEnvPath(path, cwd));
    },

    async joinPath(parts: string[], _context: Context): Promise<Result<string, FileError>> {
      const joined = parts.filter((p) => p.length > 0).join("/");
      return ok(resolveCamelEnvPath(joined, cwd));
    },

    async exists(path: string, _context: Context): Promise<Result<boolean, FileError>> {
      const canonical = resolveCamelEnvPath(path, cwd);
      const info = await getFileInfo(canonical);
      return ok(info.ok);
    },

    async fileInfo(path: string, _context: Context): Promise<Result<FileInfo, FileError>> {
      return getFileInfo(resolveCamelEnvPath(path, cwd));
    },

    async readTextFile(path: string, _context: Context): Promise<Result<string, FileError>> {
      const loaded = await loadFileBytes(resolveCamelEnvPath(path, cwd));
      if (!loaded.ok) return loaded;
      return ok(decoder.decode(loaded.value.bytes));
    },

    readBinaryFile: () => unsupported<Uint8Array>("readBinaryFile"),
    openTextLineReader: () => unsupported<TextLineReader>("openTextLineReader"),
    readTextLines: () => unsupported<string[]>("readTextLines"),

    async openBinaryReader(
      path: string,
      _options: { noFollow?: boolean } | undefined,
      _context: Context,
    ): Promise<Result<BinaryReader, FileError>> {
      const canonical = resolveCamelEnvPath(path, cwd);
      const loaded = await loadFileBytes(canonical);
      if (!loaded.ok) return loaded;
      return ok(createInMemoryBinaryReader(canonical, loaded.value));
    },

    async writeFile(
      path: string,
      content: string | Uint8Array,
      _context: Context,
    ): Promise<Result<void, FileError>> {
      return writeCamelFile(resolveCamelEnvPath(path, cwd), content);
    },

    appendFile: () => unsupported<void>("appendFile"),
    truncateFile: () => unsupported<void>("truncateFile"),
    flushFile: () => unsupported<void>("flushFile"),
    flushDir: () => unsupported<void>("flushDir"),

    async renameFile(
      sourcePath: string,
      destinationPath: string,
      _context: Context,
    ): Promise<Result<void, FileError>> {
      const from = resolveCamelEnvPath(sourcePath, cwd);
      const to = resolveCamelEnvPath(destinationPath, cwd);
      if (isVirtualSkillsPath(from) || isVirtualSkillsPath(to)) {
        return err(
          new FileError("permission_denied", "Virtual skills directory is read-only", isVirtualSkillsPath(from) ? from : to),
        );
      }
      const denial = readOnlyDenial(from, true) ?? readOnlyDenial(to);
      if (denial) return err(denial);
      if (from === TMP_ROOT || to === TMP_ROOT) return err(new FileError("is_directory", "'/tmp' is a directory", TMP_ROOT));
      if (isTempScratchPath(from) && isTempScratchPath(to)) {
        if (hasLiveVm() && cfs.writeVmTmp) {
          try {
            const { lineage, branch } = await resolveLineage();
            const flushed = await flushDirtyTmpToVm(lineage, branch);
            const res = await cfs.writeVmTmp(lineage, { ref: branch, ops: [
              { kind: "move", from: toTmpRelativePath(from), path: toTmpRelativePath(to) },
            ] });
            if (res.applied) return ok(undefined);
            for (const [path, entry] of flushed ?? []) if (!tmpEntries.has(path)) tmpEntries.set(path, entry);
          } catch (error) {
            return err(tmpError(error, from));
          }
        }
        const entry = tmpEntries.get(from);
        if (!entry) return err(new FileError("not_found", `Path '${from}' not found`, from));
        scratch.ensureTmpParentDirs(to);
        tmpEntries.delete(from);
        tmpEntries.set(to, { ...entry, mtimeMs: Date.now() });
        return ok(undefined);
      }
      if (isTempScratchPath(from) || isTempScratchPath(to)) {
        const loaded = await loadFileBytes(from);
        if (!loaded.ok) return loaded;
        const written = await writeCamelFile(to, loaded.value.bytes);
        return written.ok ? envObj.remove(from, undefined, _context) : written;
      }
      try {
        const { repoId, lineage, branch } = await getRepoInfo();
        const fromRel = toRepoRelativePath(from);
        const toRel = toRepoRelativePath(to);
        const out = await cfs.write(lineage, {
          ref: branch,
          holder: opts.agentId,
          author: `agent:${opts.agentId}`,
          message: `rename ${fromRel} -> ${toRel}`,
          moves: [{ from: fromRel, to: toRel }],
        });
        opts.onFilesChanged?.(out.changed);
        await opts.onRepoCommit?.(repoId, out.commit);
        return ok(undefined);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return err(new FileError("unknown", msg, from, error instanceof Error ? error : undefined));
      }
    },

    listDir: () => unsupported<FileInfo[]>("listDir"),
    openDirReader: () => unsupported<DirReader>("openDirReader"),

    async listFiles(
      path: string,
      options: ListFilesOptions | undefined,
      _context: Context,
    ): Promise<Result<FileListing, FileError>> {
      const canonical = resolveCamelEnvPath(path, cwd);
      const maxEntries = options?.maxEntries ?? 50_000;
      const exclude = new Set(options?.exclude ?? []);
      const includeHidden = options?.hidden ?? true;

      if (isVirtualSkillsPath(canonical)) {
        const all = await listAllVirtualSkillFiles();
        const prefix = canonical === SKILLS_ROOT ? `${SKILLS_ROOT}/` : `${canonical}/`;
        const entries: FileListEntry[] = [];
        let truncated = false;
        for (const item of all) {
          if (!item.path.startsWith(prefix)) continue;
          const rel = item.path.slice(prefix.length);
          if (entries.length >= maxEntries) {
            truncated = true;
            break;
          }
          entries.push({ path: rel, kind: "file" });
        }
        return ok({ entries, truncated });
      }

      if (isTempScratchPath(canonical)) {
        try {
          const { entries, truncated } = await scratch.list(cfs, canonical, true, maxEntries);
          return ok({ entries: entries.map(({ path, kind }) => ({ path, kind })), truncated });
        } catch (error) {
          return err(tmpError(error, canonical));
        }
      }

      try {
        const { lineage, branch } = await getRepoInfo();
        const repoPath = toRepoRelativePath(canonical);
        const listing = await cfs.ls(lineage, {
          at: opts.at?.trim() || branch,
          path: repoPath,
          recursive: true,
        });
        const basePrefix = repoPath ? `${repoPath.replace(/\/+$/, "")}/` : "";
        const entries: FileListEntry[] = [];
        let truncated = false;
        for (const item of listing.entries) {
          const clean = item.path.replace(/^\/+/, "");
          const rel = basePrefix && clean.startsWith(basePrefix) ? clean.slice(basePrefix.length) : clean;
          if (!rel) continue;
          const segs = rel.split("/");
          if (segs.includes(".git")) continue;
          if (!includeHidden && segs.some((s) => s.startsWith("."))) continue;
          if (segs.some((s) => exclude.has(s))) continue;
          if (entries.length >= maxEntries) {
            truncated = true;
            break;
          }
          entries.push({
            path: rel,
            kind: item.type === "dir" ? "directory" : item.type === "symlink" ? "symlink" : "file",
          });
        }
        return ok({ entries, truncated });
      } catch (error) {
        const apiErr = extractApiError(error);
        if (apiErr?.status === 404) {
          return err(new FileError("not_found", apiErr.message, canonical));
        }
        const msg = error instanceof Error ? error.message : String(error);
        return err(new FileError("unknown", msg, canonical, error instanceof Error ? error : undefined));
      }
    },

    watch: () => unsupported<FileWatcher>("watch"),
    createDir: () => unsupported<void>("createDir"),

    async remove(
      path: string,
      options: { recursive?: boolean; force?: boolean } | undefined,
      _context: Context,
    ): Promise<Result<void, FileError>> {
      const canonical = resolveCamelEnvPath(path, cwd);
      if (isVirtualSkillsPath(canonical)) {
        return err(
          new FileError("permission_denied", `Virtual skills path '${canonical}' is read-only`, canonical),
        );
      }
      if (isTempScratchPath(canonical)) {
        if (canonical === TMP_ROOT) return err(new FileError("is_directory", "'/tmp' is a directory", canonical));
        let existed;
        try {
          existed = await scratch.remove(cfs, canonical);
        } catch (error) {
          return err(tmpError(error, canonical));
        }
        if (options?.recursive) {
          const prefix = `${canonical}/`;
          for (const key of [...tmpEntries.keys()]) {
            if (key.startsWith(prefix)) tmpEntries.delete(key);
          }
        }
        if (!existed && !options?.force) {
          return err(new FileError("not_found", `Path '${canonical}' not found`, canonical));
        }
        return ok(undefined);
      }

      const repoPath = toRepoRelativePath(canonical);
      if (!repoPath) {
        return err(new FileError("permission_denied", "Cannot remove workspace root", canonical));
      }
      const denial = readOnlyDenial(canonical, true);
      if (denial) return err(denial);
      try {
        const { repoId, lineage, branch } = await getRepoInfo();
        const out = await cfs.write(lineage, {
          ref: branch,
          holder: opts.agentId,
          author: `agent:${opts.agentId}`,
          message: `delete ${repoPath}`,
          deletes: [repoPath],
        });
        opts.onFilesChanged?.(out.changed);
        await opts.onRepoCommit?.(repoId, out.commit);
        return ok(undefined);
      } catch (error) {
        const apiErr = extractApiError(error);
        if (apiErr?.status === 404 && options?.force) {
          return ok(undefined);
        }
        const msg = error instanceof Error ? error.message : String(error);
        return err(new FileError("unknown", msg, canonical, error instanceof Error ? error : undefined));
      }
    },

    async createTempDir(
      prefix: string | undefined,
      _context: Context,
    ): Promise<Result<string, FileError>> {
      const cleanPrefix = (prefix || "pi-").replace(/[^A-Za-z0-9._-]/g, "");
      const dirPath = `${TMP_ROOT}/${cleanPrefix}${randomId("d", 6)}`;
      spillDirs.add(dirPath);
      tmpEntries.set(dirPath, { dirty: true, kind: "directory", bytes: new Uint8Array(0), mtimeMs: Date.now() });
      return ok(dirPath);
    },

    async createTempFile(
      options: { prefix?: string; suffix?: string } | undefined,
      _context: Context,
    ): Promise<Result<string, FileError>> {
      const cleanPrefix = (options?.prefix || "pi-").replace(/[^A-Za-z0-9._-]/g, "");
      const cleanSuffix = (options?.suffix || ".tmp").replace(/[^A-Za-z0-9._-]/g, "");
      const filePath = `${TMP_ROOT}/${cleanPrefix}${randomId("f", 6)}${cleanSuffix}`;
      spillPaths.add(filePath);
      tmpEntries.set(filePath, { dirty: true, kind: "file", bytes: new Uint8Array(0), mtimeMs: Date.now() });
      return ok(filePath);
    },

    async exec(
      command: string | readonly string[],
      options: ShellExecOptions | undefined,
      context: Context,
    ): Promise<Result<ShellExecResult, ExecutionError>> {
      if (context.abortSignal?.aborted) {
        return err(new ExecutionError("aborted", "Command aborted before execution"));
      }

      const commandStr = Array.isArray(command)
        ? command
            .map((arg) => `'${String(arg).replace(/'/g, "'\\''")}'`)
            .join(" ")
        : String(command);

      try {
        const { network, egressSecrets } = vmRequestFor(opts, null);
        // Refused before any repository or VM work: a limited agent never runs a command with open egress, and an
        // agent with vault environment variables only runs behind the gateway that substitutes them.
        if (network || egressSecrets.length) cfs.assertCanLimitNetwork?.();
        const waitStartedAt = Date.now();
        // The VM needs only the lineage; the repository record is created meanwhile (a new agent's first command)
        // and waited for just before the exec, whose commit it records.
        const repoInfo = getRepoInfo();
        repoInfo.catch(() => {});
        const { lineage, branch } = opts.ensureLineage ? await opts.ensureLineage() : await repoInfo;
        const repoMs = Date.now() - waitStartedAt;
        let bootServerMs: number | undefined;

        const envWaitStartedAt = Date.now();
        const environment = (await opts.resolveEnvironment?.()) ?? null;
        const environmentWaitMs = environment ? Date.now() - envWaitStartedAt : 0;
        const vmReq = vmRequestFor(opts, environment);
        const { access, size, policyKey, servicesKey } = vmReq;
        const usable = (v: { leaseExpiresAt: number } | null) => v !== null && v.leaseExpiresAt > Date.now() + 5_000;
        let session = opts.getVmSession?.(branch, policyKey, lineage) ?? null;
        // Without a VM of its own, a command waits for a prewarm in flight, which saves the VM it would boot (a failed
        // prewarm is the prewarm's to log). With one, it runs at once: a prewarm reusing that VM adds nothing, and if the
        // VM has idled out the retry below waits in the lineage for the prewarm's boot. A wait counts as this command's
        // boot wait (vmBootMs), so a prewarm never hides time a command waited.
        let prewarmWaitMs = 0;
        if (!usable(session) && opts.awaitVmPrewarm) {
          const prewarmAt = Date.now();
          await opts.awaitVmPrewarm();
          prewarmWaitMs = Date.now() - prewarmAt;
          session = opts.getVmSession?.(branch, policyKey, lineage) ?? null;
        }
        let bootMs = prewarmWaitMs >= 50 ? prewarmWaitMs : 0;
        let ownBootMs = 0;
        let booted: { reused?: boolean } | null = null;
        if (!session || !usable(session)) {
          const res = await bootAndSaveVm(cfs, opts, lineage, branch, vmReq);
          ownBootMs = res.bootMs;
          bootMs += ownBootMs;
          bootServerMs = res.vm.serverMs;
          booted = res.vm;
          session = { vmId: res.vm.vmId, leaseExpiresAt: res.vm.leaseExpiresAt };
        }
        if (environmentWaitMs > 0 || bootMs > 0) opts.onVmWait?.({ environmentWaitMs, bootMs });
        let bootSource = vmBootSourceOf(booted, environment);
        if (!booted) bootSource = opts.takePrewarmBootSource?.() ?? bootSource;
        // How long this command waited for a VM before it could run: its repository and its own boot.
        if (repoMs + bootMs >= 100) {
          console.log(JSON.stringify({
            event: "camelfs_exec_vm_wait",
            agentId: opts.agentId,
            vmId: session.vmId,
            repoMs,
            bootMs,
          }));
        }

        const timeoutHint = heredocTimeoutHint(commandStr);
        const timeoutS = vmExecTimeoutS(options?.timeout);
        const execRequest: CamelFsVmExecRequest = {
          execId: opts.execId || randomId("exec", 8),
          command: commandStr,
          ...(options?.cwd && options.cwd !== WORKSPACE_ROOT ? { cwd: options.cwd } : {}),
          ...(options?.env && Object.keys(options.env).length > 0 ? { env: options.env } : {}),
          timeoutS,
          networkKey: vmEgressKey(network, egressSecrets),
          accessKey: workspaceAccessKey(access),
          envKey: environment?.envKey ?? "",
          sizeKey: vmSizeKey(size),
          ...(vmReq.requestedIdleTimeoutS ? { requestedIdleTimeoutS: vmReq.requestedIdleTimeoutS } : {}),
          ...(servicesKey ? { servicesKey } : {}),
          commit: {
            author: `agent:${opts.agentId}`,
            message: `bash: ${commandStr.slice(0, 72)}`,
            skip: false,
          },
        };

        const repoWaitAt = Date.now();
        const { repoId } = await repoInfo;
        const repoWaitMs = Date.now() - repoWaitAt;
        if (context.abortSignal?.aborted || opts.isRunAborted?.()) return err(new ExecutionError("aborted", "Command aborted"));
        opts.onVmExecStart?.(timeoutS);
        let execRes: CamelFsVmExecResult;
        const execStartedAt = Date.now();
        let execVmId = session.vmId;
        let flushed: [string, TmpScratchEntry][] | null = null;
        const restore = () => {
          for (const [path, entry] of flushed ?? []) if (!tmpEntries.has(path)) tmpEntries.set(path, entry);
        };
        try {
          flushed = await flushDirtyTmpToVm(lineage, branch, execVmId);
          execRes = await cfs.execVm(session.vmId, lineage, execRequest);
        } catch (execErr) {
          const apiErr = extractApiError(execErr);
          if (!apiErr || apiErr.status >= 500) {
            opts.clearVmSession?.(branch, session.vmId);
            return err(
              new ExecutionError(
                "spawn_error",
                execErr instanceof Error ? execErr.message : String(execErr),
                execErr instanceof Error ? execErr : undefined,
              ),
            );
          }
          // vm_stopped: the reaper took the VM between commands. vm_lost: the container restarted
          // and the daemon no longer has the session (the lineage marks the row lost). 404 for this
          // VM id: the cached session points at a VM that does not exist in this lineage. None ran
          // the command, and a new boot starts from the last committed workspace, so retry once.
          if (isMissingVmExecError(apiErr, session.vmId)) {
            restore();
            opts.clearVmSession?.(branch, session.vmId);
            // An interrupted shell can report vm_lost. Never restart its command after cancellation.
            if (context.abortSignal?.aborted || opts.isRunAborted?.()) return err(new ExecutionError("aborted", "Command aborted"));
            const { vm: retryVm, bootMs: retryBootMs } = await bootAndSaveVm(cfs, opts, lineage, branch, vmReq);
            // The cached VM was gone: this command's VM is the fresh boot, whatever the cache said.
            bootSource = vmBootSourceOf(retryVm, environment);
            // The usual way back after an idle stop: this boot is the command's wait too (vmBootMs), as a first boot is.
            bootMs += retryBootMs;
            opts.onVmWait?.({ environmentWaitMs: 0, bootMs: retryBootMs });
            execVmId = retryVm.vmId;
            try {
              flushed = await flushDirtyTmpToVm(lineage, branch, execVmId);
              execRes = await cfs.execVm(retryVm.vmId, lineage, execRequest);
            } catch (retryErr) {
              const retryApiErr = extractApiError(retryErr);
              if (retryApiErr && isMissingVmExecError(retryApiErr, retryVm.vmId)) restore();
              if (!retryApiErr || retryApiErr.status >= 500 || isMissingVmExecError(retryApiErr, retryVm.vmId)) {
                opts.clearVmSession?.(branch, retryVm.vmId);
              }
              throw retryErr;
            }
          } else {
            return err(
              new ExecutionError(
                "unknown",
                apiErr.message,
                execErr instanceof Error ? execErr : undefined,
              ),
            );
          }
        }

        // The command extended the VM's lease by its idle window: keep the session (the agent's alarm stops a VM whose
        // session lease ends) as long as the lineage keeps the VM, not 600 s from its boot.
        if (execRes.leaseExpiresAt && execRes.leaseExpiresAt > (session.vmId === execVmId ? session.leaseExpiresAt : 0)) {
          opts.saveVmSession?.(branch, execVmId, execRes.leaseExpiresAt, policyKey, lineage);
        }
        // Where a command's wait goes: the repository, the boot (and its RPC hop), the exec (and its hop). The hops are
        // the caller's wait minus the lineage DO's own time (serverMs), so no two clocks are compared.
        const execMs = Date.now() - execStartedAt;
        opts.onVmReady?.(bootSource);
        console.log(JSON.stringify({
          event: "camelfs_bash_timing",
          bootSource,
          agentId: opts.agentId,
          vmId: execVmId,
          repoMs,
          ...(repoWaitMs >= 5 ? { repoWaitMs } : {}),
          bootMs,
          ...(bootServerMs !== undefined ? { bootHopMs: Math.max(0, ownBootMs - bootServerMs) } : {}),
          ...(prewarmWaitMs ? { prewarmWaitMs } : {}),
          execMs,
          ...(execRes.serverMs !== undefined ? { execHopMs: Math.max(0, execMs - execRes.serverMs) } : {}),
          commandMs: execRes.durationMs,
          totalMs: Date.now() - waitStartedAt,
          ...(execRes.commit?.timing ? { commit: execRes.commit.timing } : {}),
        }));
        if (execRes.commit?.timing) opts.onVmCommit?.(execRes.commit.timing);
        opts.onVmBillableMs?.(execRes.billableMs || execRes.durationMs || 0, billedInstanceType(execRes, size, opts.env));
        if (execRes.commit?.filesChanged?.length) {
          opts.onFilesChanged?.(execRes.commit.filesChanged);
        }
        if (execRes.commit?.commit) {
          await opts.onRepoCommit?.(repoId, execRes.commit.commit);
        }
        if (execRes.commit) {
          opts.onCommitState?.({
            pending: Boolean(execRes.commit.pending),
            ...(execRes.commit.skipped?.length ? { skipped: execRes.commit.skipped } : {}),
          });
        }

        if (execRes.commit?.error) {
          // The command ran, but its file changes are not committed yet. They are still in the live
          // workspace and the next command re-collects them; the model must know not to trust the
          // repo view for these files and to stop if it keeps happening.
          const lost = execRes.commit.error.code === "vm_lost";
          if (lost) opts.clearVmSession?.(branch, execVmId);
          const note = lost
            ? `\ncamelfs: the command ran, but the sandbox was lost before its file changes were committed ` +
              `(${execRes.commit.error.code}). Those changes are gone: the workspace is back at the last commit. ` +
              `Do not assume the command's files exist; check, and redo what is needed.\n`
            : `\ncamelfs: ${execRes.commit.changed ? "some of the file changes" : "the file changes"} from this command were NOT committed ` +
              `(${execRes.commit.error.code}: ${execRes.commit.error.message}). ` +
              `They are still in the live workspace; the next command tries to commit them again. ` +
              `If this repeats, stop and report it.\n`;
          execRes = { ...execRes, stderr: `${execRes.stderr ?? ""}${note}` };
        } else if (execRes.commit?.pending) {
          // A large delta is committed in batches: this commit holds part of it, and the rest stays in the live
          // workspace until the next command or the sandbox's stop commits it (the stop waits for all of it).
          const note = `\ncamelfs: this command changed more files than one checkpoint commits; ` +
            `${execRes.commit.filesChanged.length} are committed and the rest are still in the live workspace. ` +
            `They are committed by the next command, or before the sandbox stops.\n`;
          execRes = { ...execRes, stderr: `${execRes.stderr ?? ""}${note}` };
        }
        const fileList = (files: Array<{ path: string; size: number }>) =>
          files.slice(0, 20).map((f) => `/workspace/${f.path} (${(f.size / (1024 * 1024)).toFixed(1)} MiB)`).join(", ") +
          (files.length > 20 ? `, and ${files.length - 20} more` : "");
        const limitMiB = (files: Array<{ limit?: number }>) => {
          const limit = files.find((f) => f.limit)?.limit;
          return limit ? `${Math.round(limit / (1024 * 1024))} MiB` : "the per-file limit";
        };
        if (execRes.commit?.skipped?.length) {
          // Everything else from the command is committed; these files are over the sandbox's per-file limit.
          const files = execRes.commit.skipped;
          const note = `\ncamelfs: NOT saved, over the ${limitMiB(files)} per-file limit: ${fileList(files)}. ` +
            `Everything else is committed. These files exist only in this sandbox and are lost when it stops; ` +
            `split or compress them, or delete them if they are not needed.\n`;
          execRes = { ...execRes, stderr: `${execRes.stderr ?? ""}${note}` };
        }
        if (execRes.commit?.lostOnStop?.length) {
          const files = execRes.commit.lostOnStop;
          const note = `\ncamelfs: when the previous sandbox stopped, these files were over the ${limitMiB(files)} per-file ` +
            `limit and were NOT saved: ${fileList(files)}. Everything else was committed. Recreate them if needed.\n`;
          execRes = { ...execRes, stderr: `${execRes.stderr ?? ""}${note}` };
        }

        // Pi's bash tool rebuilds timeout errors from the duration alone. Keep the hint in
        // stderr for the model as well as in the ExecutionError for direct exec callers.
        if (execRes.timedOut && timeoutHint) {
          execRes = { ...execRes, stderr: `${execRes.stderr ?? ""}${timeoutHint}\n` };
        }
        // PEP 668 also blocks uv pip install --system on the Debian image.
        if (!execRes.timedOut && execRes.exitCode !== 0 && /^error: externally-managed-environment$/im.test(execRes.stderr)) {
          const hint = "Use .venv/bin/python for scripts after running: python3 -m venv .venv && .venv/bin/python -m pip install PACKAGE";
          execRes = { ...execRes, stderr: `${execRes.stderr}\n${hint}\n` };
        }
        if (execRes.stdout) {
          options?.onOutput?.(execRes.stdout, context, { stream: "stdout" });
        }
        if (execRes.stderr) {
          options?.onOutput?.(execRes.stderr, context, { stream: "stderr" });
        }

        let spillPath: string | undefined;
        if (options?.spill) {
          const combined = `${execRes.stdout ?? ""}${execRes.stderr ?? ""}`;
          const combinedBytes = encoder.encode(combined).byteLength;
          const lineCount = combined ? combined.split("\n").length : 0;
          if (
            combinedBytes > options.spill.afterBytes ||
            lineCount > options.spill.afterLines
          ) {
            const tmpFile = await envObj.createTempFile(
              { prefix: "pi-bash-", suffix: ".log" },
              context,
            );
            if (tmpFile.ok) {
              await envObj.writeFile(tmpFile.value, combined, context);
              spillPath = tmpFile.value;
            }
          }
        }

        if (execRes.timedOut) {
          const timeoutErr = new ExecutionError(
            "timeout",
            `Command timed out after ${timeoutS} seconds${timeoutHint}`,
          );
          if (spillPath) timeoutErr.spillPath = spillPath;
          return err(timeoutErr);
        }

        return ok({
          exitCode: execRes.exitCode,
          ...(spillPath ? { spillPath } : {}),
        });
      } catch (error) {
        return err(
          new ExecutionError(
            "unknown",
            error instanceof Error ? error.message : String(error),
            error instanceof Error ? error : undefined,
          ),
        );
      }
    },

    async cleanup(_context: Context): Promise<void> {
      if (!opts.tmpEntries) {
        tmpEntries.clear();
        tmpEntries.set(TMP_ROOT, { kind: "directory", bytes: new Uint8Array(0), mtimeMs: Date.now() });
      }
    },
  };

  return envObj;
}
