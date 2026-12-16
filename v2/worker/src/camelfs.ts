import { mintCamelfsToken, randomId } from "./crypto.ts";
import type { CamelfsLineageDO, CamelFsVmRow } from "./camelfs/lineage-do.ts";
import { decodeVmLineage, grepWithDaemon, READ_MANY_MAX_PATHS } from "./camelfs/objects.ts";
import { ApiError, type Env, type RpcStub } from "./types.ts";
import { isMissingRpcMethod } from "./tenant-rpc.ts";
import type { NetworkPolicy } from "./lib/network-policy.ts";
import type { EgressSecretBinding } from "./lib/egress-secrets.ts";
import type { SandboxService } from "./lib/sandbox-env.ts";
import { isRestricted, workspaceAccessKey, type WorkspaceAccess } from "./lib/workspace-access.ts";
import { vmSizesSupported, type VmSize } from "./lib/vm-size.ts";
import { FetchError, fetchChecked } from "./lib/reliable.ts";
import { retryWhileBindingPending } from "./lib/transfer-window.ts";
import type { RepoEventSource } from "./camelfs/repo-events.ts";
import type { TenantDO } from "./tenant-do.ts";
import type { RepoRecord } from "./tenant/shared.ts";

export interface CamelFsRefInfo {
  name: string;
  commit: string;
  tree: string;
  updatedAt: number;
  lease?: {
    holder: string;
    epoch: number;
    expiresAt: number;
  } | null;
}

export interface CamelFsWriteRequest {
  ref: string;
  expectedCommit?: string;
  holder?: string;
  author?: string;
  message?: string;
  puts?: Array<{
    path: string;
    content?: string;
    base64?: string;
    /**
     * The object hash of a blob already uploaded to this repo (`PUT /v2/repos/:id/blobs/:hash`): the write names it
     * instead of carrying the bytes, so a large file never travels in this request or its RPC.
     */
    blob?: string;
    mode?: number;
  }>;
  deletes?: string[];
  moves?: Array<{ from: string; to: string }>;
  /** Explicit webhook event source override (`"api"`, `"mcp"`, `"agent"`, `"channel"`). */
  eventSource?: RepoEventSource;
  /** Suppresses `repo.checkpoint` emission (for internal non-workspace lineages). */
  suppressEvent?: boolean;
}

/** A lineage object still on code from before blob uploads (a deferred update): it updates when it next idles. */
function blobsUpdating(): ApiError {
  return new ApiError(503, "camelfs_updating", "This repository's storage is still updating to support blob uploads; retry in a minute");
}

/** A lineage object still on code from before shallow forks (a deferred update): it updates when it next idles. */
function shallowForkUpdating(): ApiError {
  return new ApiError(503, "camelfs_updating", "This repository's storage is still updating to support shallow forks; retry in a minute");
}

export interface CamelFsWriteResponse {
  commit: string;
  tree: string;
  changed: string[];
  totalBytes: number;
}

export interface CamelFsTmpListing {
  entries: { path: string; kind: "file" | "directory"; size: number }[];
  truncated: boolean;
}

export interface CamelFsTmpOp {
  kind: "put" | "delete" | "move";
  path: string;
  from?: string;
  mode?: number;
  base64?: string;
}

export interface CamelFsReadResponse {
  commit: string;
  path: string;
  size: number;
  mode: number;
  binary: boolean;
  content: string | null;
  base64: string | null;
}

export interface CamelFsLsEntry {
  path: string;
  type: "file" | "dir" | "symlink";
  size: number;
  mode: number;
  hash: string;
}

export interface CamelFsLsResponse {
  commit: string;
  entries: CamelFsLsEntry[];
}

export interface CamelFsGrepMatch {
  path: string;
  line: number;
  column: number;
  text: string;
}

export interface CamelFsGrepResponse {
  commit: string;
  matches: CamelFsGrepMatch[];
  warning?: string;
}

export interface CamelFsCommitInfo {
  commit: string;
  tree: string;
  parents: string[];
  author: string;
  message: string;
  createdAt: number;
}

export interface CamelFsVmInfo {
  vmId: string;
  lineage: string;
  ref: string;
  holder: string;
  state: "running" | "stopped" | "lost";
  headCommit: string;
  reused?: boolean;
  leaseExpiresAt: number;
  /** The sandbox policy the VM runs under, as the lineage DO applied it (absent from code before policies). */
  networkKey?: string;
  accessKey?: string;
  envKey?: string;
  /** `vmSizeKey` of the size its container started at (absent from code before sizes). */
  sizeKey?: string;
  /** `sandboxServicesKey` of the services it runs (absent from code before services). */
  servicesKey?: string;
  /** How long the lineage DO spent on the call (its own clock): the caller's wait minus this is the RPC hop. */
  serverMs?: number;
  /** Idle seconds the VM stays up after a command (`vms.active_idle_timeout_s`); absent from code before it. */
  activeIdleTimeoutS?: number;
}

export interface CamelFsVmExecRequest {
  execId: string;
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  timeoutS?: number;
  /**
   * `sandboxNetworkKey` of the network policy the caller runs under ("" or absent: unrestricted). A VM booted under
   * another policy answers 410 `vm_stopped`, so the caller boots one under its own policy instead of reusing it.
   */
  networkKey?: string;
  /**
   * `workspaceAccessKey` of the policy the caller runs under ("" or absent: writable). A VM booted under
   * another policy answers 410 `vm_stopped`, so the caller boots one under its own policy instead of reusing it.
   */
  accessKey?: string;
  /** `sandboxEnvKey` of the environment the caller runs under ("" or absent: bare image); another answers 410 `vm_stopped`. */
  envKey?: string;
  /** `vmSizeKey` of the size the caller runs at ("" or absent: the deployment's); another answers 410 `vm_stopped`. */
  sizeKey?: string;
  /**
   * The agent's idle window (`sandbox.idleTimeoutSeconds`, lib/vm-idle.ts): raises the running VM's (never lowers it),
   * so a longer setting applies to a VM the agent already holds.
   */
  requestedIdleTimeoutS?: number;
  /**
   * `sandboxServicesKey` of the services the caller runs with. Sent only with services; a VM with other services (or
   * none) answers 410 `vm_stopped`.
   */
  servicesKey?: string;
  commit?: {
    author?: string;
    message?: string;
    skip?: boolean;
  };
}

export interface CamelFsVmExecResult {
  /**
   * The VM's lease after the command (the lineage extends it by the command's timeout, a grace and the VM's idle
   * window); the agent keeps its cached VM session until then. Absent from a lineage before it.
   */
  leaseExpiresAt?: number;
  execId: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  cwd: string;
  timedOut: boolean;
  /**
   * Set when a stream exceeded the exec output bound (`EXEC_OUTPUT_LIMITS`): its middle was replaced
   * by a `[camelfs: output truncated, N bytes omitted]` marker and `bytes` is the full size produced.
   */
  truncated?: { stdout: boolean; stderr: boolean; stdoutBytes: number; stderrBytes: number };
  durationMs: number;
  billableMs: number;
  /** The instance type the VM ran at (lib/vm-size.ts): what `billableMs` is billed at. Absent from an external camelfsd. */
  instanceType?: VmSize;
  /** How long the lineage DO spent on the call (its own clock): the caller's wait minus this is the RPC hop. */
  serverMs?: number;
  commit: {
    changed: boolean;
    commit: string;
    tree: string;
    filesChanged: string[];
    /**
     * Set when the command ran but its workspace changes could not be committed. They are still in
     * the live workspace (the daemon's baseline did not move) and the next command re-collects them.
     */
    error?: { code: string; message: string };
    /**
     * Where the checkpoint's time went, in ms per phase plus its size (lineage-do.ts ExecCommitTiming). A diagnostic:
     * only on the live answer, absent from a replayed receipt and from older lineage DOs.
     */
    timing?: Record<string, number>;
    /**
     * Part of the command's changes is committed (this commit) and the rest is still in the live workspace: a delta
     * larger than one invocation commits is committed in batches, the rest by the next command or the VM's stop
     * (which keeps the VM running until everything is committed).
     */
    pending?: boolean;
    /**
     * Files left out of this checkpoint as over the sandbox's per-file limit (512 MiB): everything else is committed,
     * and these exist only in the live workspace until they shrink or go (they are lost when the VM stops).
     */
    skipped?: Array<{ path: string; size: number; limit?: number }>;
    /** Files an earlier VM of this agent stopped with that were over the per-file limit, so never saved (told once). */
    lostOnStop?: Array<{ path: string; size: number; limit?: number }>;
  };
}

/** Idle seconds before the lineage reaper stops a VM nobody has run a command on. */
export function defaultVmIdleTimeoutS(env: Pick<Env, "CAMELFS_VM_IDLE_TIMEOUT_S">): number {
  const n = Number(env.CAMELFS_VM_IDLE_TIMEOUT_S);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 60;
}

export type CamelFsClientEnv = Pick<Env, "CAMELFS_URL" | "CAMELFS_SIGNING_KEY" | "CAMELFS_DEV_TOKEN"> &
  Partial<
    Pick<
      Env,
      | "CAMELFS_BACKEND"
      | "CAMELFS_BUCKET"
      | "CAMELFS_LINEAGE_DO"
      | "CAMELFS_CONTAINER_DO"
      | "CAMELFS_CONTAINER_URL"
      | "CAMELFS_CONTAINER_INSTANCE"
      | "CAMELFS_VM_SIZES"
      | "CAMELFS_TEST_HOOKS"
      | "CAMELFS_VM_IDLE_TIMEOUT_S"
      | "VAULT_SECRET_NEXT"
      | "VAULT_SEAL_KEY"
      | "VAULT_SECRET"
    >
  >;

export function useCloudflareCamelfsBackend(env: CamelFsClientEnv): boolean {
  if (env.CAMELFS_BACKEND === "cloudflare") return true;
  if (env.CAMELFS_BACKEND === "http") return false;
  return Boolean(env.CAMELFS_LINEAGE_DO && env.CAMELFS_BUCKET && !env.CAMELFS_URL);
}

/** The default bound for one camelfsd call. */
const DAEMON_TIMEOUT_MS = 5 * 60_000;
/** The largest camelfsd response read (a file read comes back base64 in JSON). */
const DAEMON_MAX_BYTES = 64 * 1024 * 1024;

export class CamelFsClient {
  private readonly baseUrl: string;
  private readonly env: CamelFsClientEnv;
  private readonly tenantId: string;
  private readonly nativeCloudflare: boolean;

  constructor(env: CamelFsClientEnv, tenantId: string) {
    this.env = env;
    this.baseUrl = (env.CAMELFS_URL || "http://127.0.0.1:8790").replace(/\/+$/, "");
    this.tenantId = tenantId;
    this.nativeCloudflare = useCloudflareCamelfsBackend(env);
  }

  private lineageStub(lineage: string): RpcStub<CamelfsLineageDO> {
    if (!this.env.CAMELFS_LINEAGE_DO) {
      throw new ApiError(503, "camelfs_not_configured", "CAMELFS_LINEAGE_DO binding is not configured");
    }
    return this.env.CAMELFS_LINEAGE_DO.get(
      this.env.CAMELFS_LINEAGE_DO.idFromName(lineage),
    ) as unknown as RpcStub<CamelfsLineageDO>;
  }

  private resolveVmLineage(vmId: string, lineage: string): string {
    if (lineage && lineage !== "*") return lineage;
    const decoded = decodeVmLineage(vmId);
    if (!decoded) {
      throw new ApiError(404, "not_found", `vm "${vmId}" not found`);
    }
    return decoded;
  }

  private async request<T>(
    method: string,
    path: string,
    options?: {
      lineage?: string;
      scopes?: string[];
      query?: Record<string, string | number | boolean | undefined | null>;
      body?: unknown;
    },
  ): Promise<T> {
    const token = await mintCamelfsToken(
      this.env,
      this.tenantId,
      options?.lineage ?? "*",
      options?.scopes ?? ["repo:read", "repo:write", "vm:exec"],
    );

    const url = new URL(`${this.baseUrl}${path}`);
    if (options?.query) {
      for (const [k, v] of Object.entries(options.query)) {
        if (v !== undefined && v !== null && v !== "") {
          url.searchParams.set(k, String(v));
        }
      }
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      "X-Camel-Tenant": this.tenantId,
    };
    let bodyStr: string | undefined;
    if (options?.body !== undefined) {
      headers["Content-Type"] = "application/json";
      bodyStr = JSON.stringify(options.body);
    }

    // One deadline (an exec gets its own timeout plus grace), the status before the body, a bounded body. A daemon
    // that can't be reached is a 502/504 naming the call, with the transport error kept as its cause.
    const execS = path.endsWith("/exec") ? (options?.body as { timeoutS?: unknown } | undefined)?.timeoutS : undefined;
    const timeoutMs = typeof execS === "number" && execS > 0 ? Math.max(DAEMON_TIMEOUT_MS, execS * 1000 + 60_000) : DAEMON_TIMEOUT_MS;
    let text: string;
    try {
      const res = await fetchChecked(url.toString(), {
        timeoutMs,
        maxBytes: DAEMON_MAX_BYTES,
        errorBodyBytes: 64 * 1024,
        label: `camelfsd ${method} ${path}`,
        init: { method, headers, body: bodyStr },
      });
      text = res.text();
    } catch (err) {
      if (!(err instanceof FetchError)) throw err;
      if (err.kind === "status") {
        const body = err.body ?? "";
        let parsed: unknown = null;
        try {
          parsed = body ? JSON.parse(body) : null;
        } catch {
          parsed = null;
        }
        const errObj =
          parsed && typeof parsed === "object" && "error" in parsed
            ? (parsed as { error?: { code?: string; message?: string } }).error
            : undefined;
        const status = err.status!;
        throw new ApiError(status, errObj?.code ?? `camelfs_${status}`, errObj?.message ?? (body || `camelfsd HTTP ${status}`));
      }
      if (err.kind === "too_large") throw new ApiError(502, "camelfs_response_too_large", `camelfsd ${method} ${path}: response over ${DAEMON_MAX_BYTES} bytes`);
      const cause = err.cause ?? err;
      const detail = cause instanceof Error ? cause.message : String(cause);
      if (err.kind === "timeout") {
        throw new ApiError(504, "camelfs_timeout", `camelfsd ${method} ${path}: no response within ${timeoutMs} ms`, { cause });
      }
      throw new ApiError(502, "camelfs_unreachable", `camelfsd ${method} ${path} failed: ${detail}`, { cause });
    }

    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }

    return parsed as T;
  }

  async healthz(): Promise<{ ok: boolean }> {
    if (this.nativeCloudflare) {
      return { ok: Boolean(this.env.CAMELFS_LINEAGE_DO && this.env.CAMELFS_BUCKET) };
    }
    try {
      const res = await fetchChecked(`${this.baseUrl}/healthz`, { timeoutMs: 10_000, maxBytes: 64 * 1024, label: "camelfsd healthz" });
      return res.json<{ ok: boolean }>();
    } catch (err) {
      if (err instanceof FetchError && err.kind === "status") {
        throw new ApiError(err.status!, "camelfs_unhealthy", `camelfsd healthz returned ${err.status}`);
      }
      throw new ApiError(503, "camelfs_unhealthy", `camelfsd healthz failed: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
  }

  async createLineage(
    lineage?: string,
    opts?: { internal?: boolean },
  ): Promise<{
    lineage: string;
    defaultRef: string;
    commit: string;
    tree: string;
  }> {
    if (this.nativeCloudflare) {
      const id = (lineage ?? "").trim() || randomId("lin");
      if (id.includes("/")) {
        throw new ApiError(400, "invalid_request", "lineage id must not contain '/'");
      }
      return this.lineageStub(id).createLineage({
        lineage: id,
        tenantId: this.tenantId,
        internal: opts?.internal,
      });
    }
    return this.request("POST", "/v1/lineages", {
      lineage: lineage ?? "*",
      scopes: ["repo:write"],
      body: { lineage, tenantId: this.tenantId },
    });
  }

  async deleteLineage(lineage: string): Promise<{ deleted: boolean }> {
    if (this.nativeCloudflare) {
      return this.lineageStub(lineage).deleteLineage();
    }
    return this.request("DELETE", `/v1/lineages/${encodeURIComponent(lineage)}`, {
      lineage,
      scopes: ["repo:write", "vm:exec"],
    });
  }

  async forkLineage(
    lineage: string,
    opts?: {
      targetLineage?: string;
      sourceRef?: string;
      targetRef?: string;
      atCommit?: string;
      internal?: boolean;
      shallow?: boolean;
    },
  ): Promise<{ lineage: string; ref: string; commit: string; tree: string; sourceCommit?: string }> {
    if (this.nativeCloudflare) {
      if (opts?.shallow) {
        try {
          return await this.lineageStub(lineage).forkLineageShallow({ ...opts, tenantId: this.tenantId });
        } catch (error) {
          if (isMissingRpcMethod(error, "forkLineageShallow")) throw shallowForkUpdating();
          throw error;
        }
      }
      return this.lineageStub(lineage).forkLineage({ ...(opts ?? {}), tenantId: this.tenantId });
    }
    if (opts?.shallow) {
      throw new ApiError(501, "shallow_fork_unsupported", "Shallow forks need the Cloudflare camelFS backend");
    }
    return this.request("POST", `/v1/lineages/${encodeURIComponent(lineage)}/fork`, {
      lineage: "*",
      scopes: ["repo:read", "repo:write"],
      body: opts ?? {},
    });
  }

  async listRefs(lineage: string, prefix?: string): Promise<{ refs: CamelFsRefInfo[] }> {
    if (this.nativeCloudflare) {
      return this.lineageStub(lineage).listRefs(prefix);
    }
    return this.request("GET", `/v1/lineages/${encodeURIComponent(lineage)}/refs`, {
      lineage,
      scopes: ["repo:read"],
      query: { prefix },
    });
  }

  async updateRef(
    lineage: string,
    req: {
      ref: string;
      commit?: string;
      expectedCommit?: string;
      holder?: string;
      delete?: boolean;
    },
  ): Promise<{ ref: string; commit: string; tree: string }> {
    if (this.nativeCloudflare) {
      return this.lineageStub(lineage).setRef(req);
    }
    return this.request("POST", `/v1/lineages/${encodeURIComponent(lineage)}/refs`, {
      lineage,
      scopes: ["repo:write"],
      body: req,
    });
  }

  async leaseRef(
    lineage: string,
    req: { ref: string; holder: string; ttlMs?: number; release?: boolean },
  ): Promise<{
    ref: string;
    commit: string;
    tree: string;
    holder: string;
    epoch: number;
    expiresAt: number;
  }> {
    if (this.nativeCloudflare) {
      return this.lineageStub(lineage).leaseRef({
        ref: req.ref,
        holder: req.holder,
        ttlMs: req.ttlMs ?? 600_000,
        ...(req.release !== undefined ? { release: req.release } : {}),
      });
    }
    return this.request("POST", `/v1/lineages/${encodeURIComponent(lineage)}/lease`, {
      lineage,
      scopes: ["repo:write"],
      body: {
        ref: req.ref,
        holder: req.holder,
        ttlMs: req.ttlMs ?? 600_000,
        ...(req.release !== undefined ? { release: req.release } : {}),
      },
    });
  }

  /**
   * Records the read-only workspace policy `holder` (an agent id) writes under in its lineage, which then refuses its
   * writes, restores and ref moves into read-only content (403 `workspace_read_only`) whether or not a VM is running.
   * Absent or writable clears it. An external camelfsd cannot enforce it and fails with 501 instead of writing freely.
   */
  async setHolderAccess(lineage: string, holder: string, access: WorkspaceAccess | undefined): Promise<void> {
    const accessKey = workspaceAccessKey(access);
    if (!this.nativeCloudflare) {
      if (access?.rootUsers) {
        throw new ApiError(
          501,
          "workspace_root_users_unsupported",
          "This camelfs backend cannot run root users (workspace.rootUsers); it needs the Cloudflare Containers backend",
        );
      }
      if (accessKey) {
        throw new ApiError(
          501,
          "workspace_read_only_unsupported",
          "This camelfs backend cannot enforce a read-only workspace; read-only workspaces need the Cloudflare Containers backend",
        );
      }
      return;
    }
    await this.lineageStub(lineage).setHolderAccess({ holder, accessKey });
  }

  /**
   * Lets `lineage` name a blob the caller just uploaded whole (`PUT /v2/repos/:id/blobs/:hash`, verified against its
   * hash on the way into R2). Only the Cloudflare backend stores uploads.
   */
  async stageUploadedBlob(lineage: string, hash: string, size: number): Promise<void> {
    if (!this.nativeCloudflare) {
      throw new ApiError(501, "blob_upload_unsupported", "Blob uploads need the Cloudflare camelFS backend");
    }
    try {
      await this.lineageStub(lineage).stageUploadedBlob({ hash, size });
    } catch (error) {
      if (isMissingRpcMethod(error, "stageUploadedBlob")) throw blobsUpdating();
      throw error;
    }
  }

  async write(lineage: string, req: CamelFsWriteRequest): Promise<CamelFsWriteResponse> {
    if (this.nativeCloudflare) {
      // A write naming uploaded blobs goes through its own method: a lineage object still on code from before blob
      // puts (deferred code updates) would otherwise take `blob` for an absent `content` and commit an empty file.
      if (req.puts?.some((p) => p.blob != null)) {
        try {
          return await this.lineageStub(lineage).writeWithBlobs(req);
        } catch (error) {
          if (isMissingRpcMethod(error, "writeWithBlobs")) throw blobsUpdating();
          throw error;
        }
      }
      return this.lineageStub(lineage).write(req);
    }
    if (req.puts?.some((p) => p.blob != null)) {
      throw new ApiError(501, "blob_upload_unsupported", "Blob puts need the Cloudflare camelFS backend");
    }
    return this.request("POST", `/v1/lineages/${encodeURIComponent(lineage)}/write`, {
      lineage,
      scopes: ["repo:write"],
      body: req,
    });
  }

  async listVmTmp(
    lineage: string,
    params: { ref?: string; path: string; recursive: boolean; maxEntries: number },
  ): Promise<CamelFsTmpListing | null> {
    if (!this.nativeCloudflare) return null;
    try {
      return await this.lineageStub(lineage).listVmTmp(params);
    } catch (err) {
      if (isMissingRpcMethod(err, "listVmTmp")) return null;
      throw err;
    }
  }

  async readVmTmp(
    lineage: string,
    params: { ref?: string; path: string; offset?: number; limit?: number },
  ): Promise<CamelFsReadResponse | null> {
    if (!this.nativeCloudflare) return null;
    try {
      return await this.lineageStub(lineage).readVmTmp(params);
    } catch (err) {
      if (isMissingRpcMethod(err, "readVmTmp")) return null;
      throw err;
    }
  }

  async writeVmTmp(
    lineage: string,
    params: { ref?: string; vmId?: string; ops: CamelFsTmpOp[] },
  ): Promise<{ applied: boolean }> {
    if (!this.nativeCloudflare) return { applied: false };
    try {
      return await this.lineageStub(lineage).writeVmTmp(params);
    } catch (err) {
      if (isMissingRpcMethod(err, "writeVmTmp")) return { applied: false };
      throw err;
    }
  }

  async read(
    lineage: string,
    params: { at?: string; path: string; offset?: number; limit?: number; bypassCache?: boolean },
  ): Promise<CamelFsReadResponse> {
    if (this.nativeCloudflare) {
      return this.lineageStub(lineage).read({
        at: params.at ?? "refs/heads/main",
        path: normalizeRepoPath(params.path),
        offset: params.offset,
        limit: params.limit,
        bypassCache: params.bypassCache,
      });
    }
    return this.request("GET", `/v1/lineages/${encodeURIComponent(lineage)}/read`, {
      lineage,
      scopes: ["repo:read"],
      query: {
        at: params.at ?? "refs/heads/main",
        path: normalizeRepoPath(params.path),
        offset: params.offset,
        limit: params.limit,
      },
    });
  }

  /**
   * Whole files at one commit, in `paths` order (`GET /v2/repos/:id/read-all`). On the Cloudflare backend: one Lineage
   * RPC per READ_MANY_MAX_PATHS paths, `concurrency` batches at a time, instead of one RPC per file. A Lineage object
   * still on code without `readMany` (a deferred update) is read file by file, as before; so is an external backend.
   */
  async readMany(lineage: string, at: string, paths: readonly string[], concurrency = 4): Promise<CamelFsReadResponse[]> {
    const out: CamelFsReadResponse[] = new Array(paths.length);
    const perFile = async (from: number, to: number) => {
      for (let i = from; i < to; i++) out[i] = await this.read(lineage, { at, path: paths[i]! });
    };
    const batches: Array<[number, number]> = [];
    for (let i = 0; i < paths.length; i += READ_MANY_MAX_PATHS) batches.push([i, Math.min(i + READ_MANY_MAX_PATHS, paths.length)]);
    let batched = this.nativeCloudflare;
    let next = 0;
    const worker = async () => {
      while (next < batches.length) {
        const [from, to] = batches[next++]!;
        if (batched) {
          try {
            const res = await this.lineageStub(lineage).readMany({ at, paths: paths.slice(from, to).map((p) => normalizeRepoPath(p)) });
            res.files.forEach((f, j) => { out[from + j] = f; });
            continue;
          } catch (error) {
            if (!isMissingRpcMethod(error, "readMany")) throw error;
            batched = false;
          }
        }
        // Batches of per-file reads keep the caller's concurrency (16 reads at a time, as read-all did).
        await Promise.all(Array.from({ length: 4 }, (_, k) => {
          const size = Math.ceil((to - from) / 4);
          return perFile(from + k * size, Math.min(from + (k + 1) * size, to));
        }));
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, batches.length) }, worker));
    return out;
  }

  async ls(
    lineage: string,
    params?: { at?: string; path?: string; recursive?: boolean | number; glob?: string },
  ): Promise<CamelFsLsResponse> {
    if (this.nativeCloudflare) {
      return this.lineageStub(lineage).ls({
        at: params?.at ?? "refs/heads/main",
        path: params?.path ? normalizeRepoPath(params.path) : "",
        recursive: Boolean(params?.recursive),
        glob: params?.glob,
      });
    }
    return this.request("GET", `/v1/lineages/${encodeURIComponent(lineage)}/ls`, {
      lineage,
      scopes: ["repo:read"],
      query: {
        at: params?.at ?? "refs/heads/main",
        path: params?.path ? normalizeRepoPath(params.path) : "",
        recursive: params?.recursive ? 1 : undefined,
        glob: params?.glob,
      },
    });
  }

  async grep(
    lineage: string,
    req: { at?: string; pattern: string; pathPrefix?: string; maxMatches?: number; bypassCache?: boolean },
  ): Promise<CamelFsGrepResponse> {
    if (this.nativeCloudflare) {
      return this.lineageStub(lineage).grep({
        at: req.at ?? "refs/heads/main",
        pattern: req.pattern,
        pathPrefix: req.pathPrefix ? normalizeRepoPath(req.pathPrefix) : undefined,
        maxMatches: req.maxMatches ?? 100,
        bypassCache: req.bypassCache,
      });
    }
    const path = `/v1/lineages/${encodeURIComponent(lineage)}/grep`;
    return grepWithDaemon(req.pattern, (pattern) => this.request<CamelFsGrepResponse>("POST", path, {
      lineage,
      scopes: ["repo:read"],
      body: {
        at: req.at ?? "refs/heads/main",
        pattern,
        pathPrefix: req.pathPrefix ? normalizeRepoPath(req.pathPrefix) : undefined,
        maxMatches: req.maxMatches ?? 100,
      },
    }));
  }

  async history(
    lineage: string,
    params?: { ref?: string; limit?: number },
  ): Promise<{ commits: CamelFsCommitInfo[] }> {
    if (this.nativeCloudflare) {
      return this.lineageStub(lineage).history({
        ref: params?.ref ?? "refs/heads/main",
        limit: params?.limit ?? 20,
      });
    }
    return this.request("GET", `/v1/lineages/${encodeURIComponent(lineage)}/history`, {
      lineage,
      scopes: ["repo:read"],
      query: {
        ref: params?.ref ?? "refs/heads/main",
        limit: params?.limit ?? 20,
      },
    });
  }

  async restore(
    lineage: string,
    req: {
      ref: string;
      targetCommit: string;
      expectedCommit?: string;
      holder?: string;
      author?: string;
      message?: string;
      eventSource?: RepoEventSource;
    },
  ): Promise<{ commit: string; tree: string }> {
    if (this.nativeCloudflare) {
      return this.lineageStub(lineage).restore(req);
    }
    return this.request("POST", `/v1/lineages/${encodeURIComponent(lineage)}/restore`, {
      lineage,
      scopes: ["repo:write"],
      body: req,
    });
  }

  /**
   * Throws unless this backend can limit a VM's egress (Cloudflare Containers, without a local daemon override). A
   * limited VM is then refused before anything boots, never run with open egress.
   */
  assertCanLimitNetwork(): void {
    if (!this.nativeCloudflare || this.env.CAMELFS_CONTAINER_URL) {
      throw new ApiError(
        501,
        "network_policy_unsupported",
        "This camelfs backend cannot limit a VM's network; limited networking needs the Cloudflare Containers backend",
      );
    }
  }

  async ensureVm(req: {
    lineage: string;
    ref: string;
    holder: string;
    vcpus?: number;
    memoryMiB?: number;
    idleTimeoutS?: number;
    leaseS?: number;
    env?: Record<string, string>;
    /** Egress limits for this VM's container; absent: unrestricted. Only the native Cloudflare backend enforces them. */
    network?: NetworkPolicy;
    /** Read-only workspace or read-only paths, enforced by the container's mounts; absent: writable. */
    access?: WorkspaceAccess;
    /** The ready environment to boot from (its snapshot); absent: the bare image. */
    environment?: { envKey: string; snapshotId: string };
    /** The VM's instance type (lib/vm-size.ts); absent: the deployment's default. Only Cloudflare Containers apply one. */
    size?: VmSize;
    /** Vault environment variables, substituted by the egress gateway (`lib/egress-secrets.ts`): native Cloudflare only. */
    egressSecrets?: EgressSecretBinding[];
    /** The agent's idle window (`sandbox.idleTimeoutSeconds`, lib/vm-idle.ts); absent: the deployment's default for the account. */
    requestedIdleTimeoutS?: number;
    /** Background services the VM starts (`sandbox.services`) and their key (`sandboxServicesKey`): native Cloudflare only. */
    services?: SandboxService[];
    servicesKey?: string;
  }): Promise<CamelFsVmInfo> {
    if (req.services?.length && !this.nativeCloudflare) {
      throw new ApiError(501, "services_unsupported", "This camelfs backend cannot run sandbox services; they need the Cloudflare Containers backend");
    }
    if (req.network || req.egressSecrets?.length) this.assertCanLimitNetwork();
    if (req.size && (!this.nativeCloudflare || !vmSizesSupported(this.env))) {
      throw new ApiError(501, "instance_type_unsupported", "This camelfs backend cannot start a VM at a chosen instance type (it needs Cloudflare Containers with CAMELFS_VM_SIZES=on)");
    }
    if (req.environment && (!this.nativeCloudflare || this.env.CAMELFS_CONTAINER_URL)) {
      throw new ApiError(501, "environment_unsupported", "This camelfs backend cannot boot a VM from an environment's snapshot");
    }
    if (isRestricted(req.access) && !this.nativeCloudflare) {
      throw new ApiError(
        501,
        "workspace_read_only_unsupported",
        "This camelfs backend cannot mount a read-only workspace; read-only workspaces need the Cloudflare Containers backend",
      );
    }
    if (req.access?.sessionDir && !this.nativeCloudflare) {
      throw new ApiError(
        501,
        "workspace_session_dir_unsupported",
        "This camelfs backend cannot link /mnt/session (workspace.sessionDir); it needs the Cloudflare Containers backend",
      );
    }
    if (req.access?.memoryDir && !this.nativeCloudflare) {
      throw new ApiError(
        501,
        "workspace_memory_dir_unsupported",
        "This camelfs backend cannot link /mnt/memory (workspace.memoryDir); it needs the Cloudflare Containers backend",
      );
    }
    if (req.access?.rootUsers && !this.nativeCloudflare) {
      throw new ApiError(
        501,
        "workspace_root_users_unsupported",
        "This camelfs backend cannot run root users (workspace.rootUsers); it needs the Cloudflare Containers backend",
      );
    }
    if (this.nativeCloudflare) {
      // A Lineage or Container object woken during a Durable Object script transfer (between the deploy that commits
      // it and the one that binds the classes) answers 503 camelfs_binding_pending and resets: the boot is retried, a
      // new stub each time, for about a minute (lib/transfer-window.ts). A refused attempt leaves no VM behind.
      return retryWhileBindingPending(() => this.lineageStub(req.lineage).bootOrReuseVm({
        vcpus: 2,
        memoryMiB: 2048,
        idleTimeoutS: defaultVmIdleTimeoutS(this.env),
        // A prewarm boots with a short idleTimeoutS; its first command raises it to the deployment's.
        activeIdleTimeoutS: defaultVmIdleTimeoutS(this.env),
        leaseS: 600,
        ...req,
      }), { label: "ensureVm" });
    }
    return this.request("POST", "/v1/vms", {
      lineage: req.lineage,
      scopes: ["repo:read", "repo:write", "vm:exec"],
      body: {
        vcpus: 2,
        memoryMiB: 2048,
        idleTimeoutS: 60,
        leaseS: 600,
        ...req,
      },
    });
  }

  async execVm(
    vmId: string,
    lineage: string,
    req: CamelFsVmExecRequest,
  ): Promise<CamelFsVmExecResult> {
    if (this.nativeCloudflare) {
      return this.lineageStub(this.resolveVmLineage(vmId, lineage)).execVm(vmId, req);
    }
    return this.request("POST", `/v1/vms/${encodeURIComponent(vmId)}/exec`, {
      lineage,
      scopes: ["repo:read", "repo:write", "vm:exec"],
      body: req,
    });
  }

  async leaseVm(
    vmId: string,
    lineage: string,
    leaseS = 600,
  ): Promise<{ vmId: string; state: string; leaseExpiresAt: number }> {
    if (this.nativeCloudflare) {
      return this.lineageStub(this.resolveVmLineage(vmId, lineage)).renewVmLease(vmId, leaseS);
    }
    return this.request("POST", `/v1/vms/${encodeURIComponent(vmId)}/lease`, {
      lineage,
      scopes: ["vm:exec"],
      body: { leaseS },
    });
  }

  async listVms(lineage: string, opts?: { limit?: number; runningRef?: string }): Promise<CamelFsVmRow[]> {
    return this.nativeCloudflare ? this.lineageStub(lineage).listVms(opts) : [];
  }

  // A normal stop leaves busy commands running. Reuse the lineage's durable pause,
  // checkpoint and stop operation. This RPC alone makes no account or suspension changes.
  async interruptVm(vmId: string, lineage: string) {
    await this.lineageStub(lineage).stopVmForAbuse(vmId);
  }

  async stopVm(
    vmId: string,
    lineage = "*",
  ): Promise<{ vmId: string; state: string; commit: string; unbilledMs: number }> {
    if (this.nativeCloudflare) {
      return this.lineageStub(this.resolveVmLineage(vmId, lineage)).stopVm(vmId);
    }
    return this.request("POST", `/v1/vms/${encodeURIComponent(vmId)}/stop`, {
      lineage,
      scopes: ["repo:write", "vm:exec"],
      body: {},
    });
  }

  async getVm(vmId: string, lineage = "*"): Promise<CamelFsVmInfo> {
    if (this.nativeCloudflare) {
      return this.lineageStub(this.resolveVmLineage(vmId, lineage)).getVm(vmId);
    }
    return this.request("GET", `/v1/vms/${encodeURIComponent(vmId)}`, {
      lineage,
      scopes: ["vm:exec"],
    });
  }
}

export function normalizeRepoPath(rawPath: string): string {
  let cleaned = rawPath.trim();
  if (cleaned.startsWith("/workspace/")) {
    cleaned = cleaned.slice("/workspace/".length);
  } else if (cleaned === "/workspace") {
    cleaned = "";
  }
  cleaned = cleaned.replace(/^\/+/, "");
  return cleaned;
}

/**
 * Resolves the source-side commit hash at which a fork was cut (`repo.forked.atCommit`). Prefers
 * `forked.sourceCommit` returned directly by `forkLineage` (correct even when shallow forks mint a
 * fresh root commit), then explicit 64-hex `atCommit` (resolving ref/branch names via `listRefs`),
 * then the source ref head, then `fallbackCommit`.
 */
export async function resolveForkSourceCommit(
  cfs: Pick<CamelFsClient, "listRefs">,
  sourceLineage: string,
  sourceRef: string,
  forked: { commit: string; sourceCommit?: string },
  explicitAtCommit?: string | null,
  fallbackCommit?: string | null,
): Promise<string> {
  if (forked.sourceCommit) return forked.sourceCommit;
  const e = explicitAtCommit?.trim();
  if (e && /^[0-9a-f]{64}$/.test(e)) return e;
  try {
    const names = e ? [e, ...(e.startsWith("refs/") ? [] : [`refs/heads/${e}`]), sourceRef] : [sourceRef];
    const refs = (await cfs.listRefs(sourceLineage, e ? undefined : sourceRef)).refs;
    for (const n of names) {
      const c = refs.find((r) => r.name === n)?.commit;
      if (c) return c;
    }
  } catch {}
  return fallbackCommit || forked.commit;
}

/** Forks a source lineage, resolves the true source commit for shallow/named refs, and registers the repo with `forkedFrom`. */
export async function forkTrackedRepo(
  cfs: CamelFsClient,
  tenantStub: Pick<RpcStub<TenantDO>, "createRepo">,
  name: string,
  sourceLineage: string,
  sourceRef: string,
  source: "api" | "agent",
  actor?: string,
  sourceRepoId?: string | null,
  atCommit?: string,
  shallow?: boolean,
  fallbackCommit?: string,
): Promise<RepoRecord> {
  const forked = await cfs.forkLineage(sourceLineage, { sourceRef, atCommit, shallow });
  return tenantStub.createRepo({
    name,
    existingLineage: forked.lineage,
    defaultRef: forked.ref,
    commit: forked.commit,
    forkedFrom: {
      repoId: sourceRepoId ?? null,
      lineage: sourceLineage,
      sourceRef,
      atCommit: await resolveForkSourceCommit(cfs, sourceLineage, sourceRef, forked, atCommit, fallbackCommit),
      source,
      ...(actor ? { actor } : {}),
    },
  });
}
