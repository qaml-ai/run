import { AgentHandle, buildQuery, sleep, unwrapArray, waitForAgentDeletion, type AgentTransport } from "./agent.ts";
import { isLocalTool, toWireToolDefinition } from "./tools.ts";
import { createChannelsApi } from "./channels.ts";
import { otelRequestError, otelView, traceHeaders } from "./trace.ts";
import { verifyWebhook } from "./webhooks.ts";
import {
  CamelRunError, type AccountSettings, type AccountSettingsPatch, type AddCreditsInput, type AgentConfig, type AgentDeleteOptions, type AgentDeletion, type AgentDefinition, type AgentListPage, type AgentSummary, type ByteStreamLike, type ListAgentsOptions,
  type ApiToken, type BillingInfo, type BillingOptions, type CamelRunAdminOptions, type CamelRunOptions, type CreatedTenant, type CreateTenantOptions, type CreateTokenInput,
  type DecisionRequest, type DecisionResult, type DefinitionConfig, type DockerfileTranslation, type FetchLike, type SandboxLayout,
  type OtelExportInput, type OtelExportView,
  type GenerateImageInput, type ImageRecord, type ListModelsOptions, type ListSkillsOptions, type ModelInfo, type RenderImageOptions, type RenderedImage, type LocalTool, type ProviderConfig, type RepoBlobUploadData, type RepoBlobUploadOptions, type RepoBlobUploadResult, type RepoCommit,
  type RepoDiffOptions, type RepoDiffResult, type RepoEntry, type RepoForkInput, type RepoGrepMatch, type RepoInfo, type RepoLeaseRefInput,
  type RepoLeaseRefResult, type RepoPutFile, type RepoReadResult, type RepoSyncFileEntry, type RepoSyncOptions, type RepoSyncResult, type RepoTokenCreateInput, type RepoTokenCreated, type RepoTokenRevokeResult, type RepoTokenSummary, type RepoUpdateRefInput, type RepoUpdateRefResult,
  type RepoWriteInput, type RepoWriteResult, type ResponseLike, type RunRecord, type SkillRecord, type SkillSummary, type SkillUpsertInput, type SpeechInput,
  type SpeechResult, type StatelessRunOptions, type SwarmCreateInput, type SwarmDetail, type SwarmGetItemOptions, type SwarmGetOptions, type SwarmIndexEntry, type SwarmItemRecord, type SwarmListOptions, type SwarmSummary, type SwarmWaitOptions, type TenantInfo, type TranscribeInput,
  type TraceOptions, type TranscriptionResult, type UpsertOptions, type WebhookEndpoint, type WebhookTestResult, type WebhookUpdateInput, type WebSocketConstructorLike,
} from "./types.ts";

export const DEFAULT_BASE_URL = "https://run.camelai.com";

/** `process.env` where there is one (Node, Bun, Deno); nothing in browsers and Workers. */
export function readEnv(): Record<string, string | undefined> {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  return proc?.env ?? {};
}

function encodeSkillSlug(slug: string): string {
  return slug
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

const sdkTextEncoder = new TextEncoder();

/** Computes camelFS content hash (`sha256("blob <len>\\0" + bytes)`) in lowercase hex via WebCrypto. */
export async function hashBlob(data: Uint8Array): Promise<string> {
  const header = sdkTextEncoder.encode(`blob ${data.byteLength}\0`);
  const framed = new Uint8Array(header.byteLength + data.byteLength);
  framed.set(header, 0);
  framed.set(data, header.byteLength);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", framed));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

interface NodeBufferLike {
  from(arrayBuffer: ArrayBufferLike, byteOffset?: number, length?: number): { toString(encoding: string): string };
}

function bytesToBase64(bytes: Uint8Array): string {
  const Buf = (globalThis as { Buffer?: NodeBufferLike }).Buffer;
  if (Buf) return Buf.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function isByteStream(value: unknown): value is ByteStreamLike {
  return Boolean(value && typeof value === "object" && typeof (value as ByteStreamLike).getReader === "function");
}

async function readAllBytes(data: Uint8Array | ByteStreamLike): Promise<Uint8Array> {
  if (data instanceof Uint8Array) return data;
  const reader = data.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

const SYNC_BLOB_THRESHOLD_BYTES = 256 * 1024;
const SYNC_MAX_BATCH_BYTES = 28 * 1024 * 1024;

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new CamelRunError("Request aborted", { code: "aborted" }));
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(signal?.reason ?? new CamelRunError("Request aborted", { code: "aborted" })); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function withRetry<T>(fn: () => Promise<T>, opts: { maxRetries?: number; signal?: AbortSignal } = {}): Promise<T> {
  const maxRetries = Math.max(0, opts.maxRetries ?? 5);
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const retryable = !opts.signal?.aborted && (
        !(err instanceof CamelRunError) ||
        (err.code !== "aborted" && (err.status === 429 || (err.status !== undefined && err.status >= 500)))
      );
      if (attempt >= maxRetries || !retryable) throw err;
      const ra = err instanceof CamelRunError ? err.retryAfterMs : undefined;
      const delayMs = ra !== undefined
        ? ra + (ra > 0 ? Math.floor(Math.random() * 100) : 0)
        : Math.round(Math.min(15_000, 200 * (2 ** attempt)) * (0.5 + Math.random() * 0.5));
      await sleepAbortable(delayMs, opts.signal);
    }
  }
}

export async function throwHttpError(res: ResponseLike, fallbackPath: string): Promise<never> {
  const raRaw = res.headers.get("retry-after")?.trim();
  const raSecs = raRaw ? Number(raRaw) : NaN;
  const raDate = raRaw && !Number.isFinite(raSecs) ? Date.parse(raRaw) : NaN;
  const retryAfterMs = Number.isFinite(raSecs) && raSecs >= 0
    ? Math.round(raSecs * 1_000)
    : Number.isFinite(raDate) ? Math.max(0, raDate - Date.now()) : undefined;
  const raw = await res.text().catch(() => "");
  let workflow: CamelRunError["workflow"];
  let code = `http_${res.status}`;
  let message = raw || `Request to ${fallbackPath} failed with status ${res.status}`;
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as { workflowId?: string; status?: string; error?: { code?: string; message?: string } | string; message?: string };
      if (res.status === 422 && parsed.status === "failed" && typeof parsed.workflowId === "string") {
        workflow = parsed as CamelRunError["workflow"];
      }
      if (parsed.error && typeof parsed.error === "object") {
        if (parsed.error.code) code = parsed.error.code;
        if (parsed.error.message) message = parsed.error.message;
      } else if (typeof parsed.error === "string") message = parsed.error;
      else if (typeof parsed.message === "string") message = parsed.message;
    } catch {}
  }
  throw new CamelRunError(message, { code, status: res.status, workflow, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) });
}

export class CamelRunAdmin {
  readonly baseUrl: string;
  private readonly adminKey: string;
  private readonly fetchImpl: FetchLike;

  constructor(options: CamelRunAdminOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.adminKey = options.adminKey;
    this.fetchImpl = options.fetch ?? (globalThis.fetch.bind(globalThis) as unknown as FetchLike);
  }

  async createTenant(input: { name: string; initialCreditsUsd?: number }): Promise<CreatedTenant> {
    const res = await this.fetchImpl(`${this.baseUrl}/v2/tenants`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Admin-Key": this.adminKey },
      body: JSON.stringify(input),
    });
    if (!res.ok) await throwHttpError(res, "/v2/tenants");
    return (await res.json()) as CreatedTenant;
  }
}

export class CamelRun {
  static createTenant(options: CreateTenantOptions): Promise<CreatedTenant> {
    return new CamelRunAdmin(options).createTenant({ name: options.name, initialCreditsUsd: options.initialCreditsUsd });
  }

  readonly baseUrl: string;
  readonly apiKey: string;
  private readonly fetchImpl: FetchLike;
  private readonly customFetch: boolean;
  private readonly wsImpl?: WebSocketConstructorLike;
  private readonly activeHandles = new Set<AgentHandle>();
  private readonly transport: AgentTransport;

  readonly tokens = {
    create: (input?: CreateTokenInput): Promise<ApiToken> => this.requestJson("POST", "/v2/tokens", input ?? {}),
    list: async (): Promise<ApiToken[]> => unwrapArray<ApiToken>(await this.requestJson("GET", "/v2/tokens"), "tokens"),
    delete: (id: string): Promise<{ deleted: boolean }> => this.requestJson("DELETE", `/v2/tokens/${encodeURIComponent(id)}`),
  };

  readonly settings = {
    get: (): Promise<AccountSettings> => this.requestJson("GET", "/v2/settings"),
    update: (patch: AccountSettingsPatch): Promise<AccountSettings> => this.requestJson("PATCH", "/v2/settings", patch),
  };

  readonly models = {
    list: async (options?: ListModelsOptions): Promise<ModelInfo[]> =>
      unwrapArray<ModelInfo>(await this.requestJson("GET", `/v2/models${buildQuery({ provider: options?.provider, include: options?.includeUnavailable ? "unavailable" : undefined, keyScope: options?.keyScope })}`), "models"),
  };

  readonly providers = {
    set: (provider: string, config: ProviderConfig): Promise<{ provider: string; ok?: boolean; configured?: boolean }> =>
      this.requestJson("PUT", `/v2/providers/${encodeURIComponent(provider)}`, config),
  };

  readonly billing = {
    get: (options?: BillingOptions): Promise<BillingInfo> =>
      this.requestJson("GET", `/v2/billing${buildQuery({ limit: options?.limit, cursor: options?.cursor ?? undefined })}`),
    addCredits: ({ adminKey, refId, ...rest }: AddCreditsInput): Promise<{ balanceUsd: number }> =>
      this.requestJson("POST", "/v2/billing/credits", { ...rest, refId: refId ?? crypto.randomUUID() }, { headers: { "X-Admin-Key": adminKey } }),
  };

  readonly definitions = {
    upsert: (slug: string, config: DefinitionConfig, options?: UpsertOptions): Promise<AgentDefinition> =>
      this.requestJson("PUT", `/v2/definitions/${encodeURIComponent(slug)}`, config,
        options?.createOnly ? { headers: { "If-None-Match": "*" } } : undefined),
    list: async (): Promise<AgentDefinition[]> => unwrapArray<AgentDefinition>(await this.requestJson("GET", "/v2/definitions"), "definitions"),
    delete: (slug: string): Promise<{ deleted: boolean }> => this.requestJson("DELETE", `/v2/definitions/${encodeURIComponent(slug)}`),
  };

  readonly skills = {
    upsert: (slug: string, input: SkillUpsertInput): Promise<SkillSummary> =>
      this.requestJson("PUT", `/v2/skills/${encodeSkillSlug(slug)}`, input),
    list: async (options?: ListSkillsOptions): Promise<SkillSummary[]> =>
      unwrapArray<SkillSummary>(await this.requestJson("GET", `/v2/skills${buildQuery({ prefix: options?.prefix, tag: options?.tag })}`), "skills"),
    get: (slug: string): Promise<SkillRecord> =>
      this.requestJson("GET", `/v2/skills/${encodeSkillSlug(slug)}`),
    delete: (slug: string): Promise<{ ok: boolean; deleted: boolean }> =>
      this.requestJson("DELETE", `/v2/skills/${encodeSkillSlug(slug)}`),
  };

  /** Sandbox helpers: `translateDockerfile` answers what `sandbox.dockerfile` would store, with nothing stored. */
  readonly sandbox = {
    translateDockerfile: (input: { dockerfile: string; buildContext?: Record<string, string>; layout?: SandboxLayout }): Promise<DockerfileTranslation> =>
      this.requestJson("POST", "/v2/sandbox/dockerfile", input),
  };

  readonly repos = {
    create: (options?: { name?: string }): Promise<RepoInfo> => this.requestJson("POST", "/v2/repos", options ?? {}),
    list: async (): Promise<RepoInfo[]> => unwrapArray<RepoInfo>(await this.requestJson("GET", "/v2/repos"), "repos"),
    get: (repoId: string): Promise<RepoInfo> => this.requestJson("GET", `/v2/repos/${encodeURIComponent(repoId)}`),
    delete: (repoId: string): Promise<{ deleted: boolean }> => this.requestJson("DELETE", `/v2/repos/${encodeURIComponent(repoId)}`),
    read: (repoId: string, options: { path: string; at?: string; offset?: number; limit?: number }): Promise<RepoReadResult> =>
      this.requestJson("GET", `/v2/repos/${encodeURIComponent(repoId)}/files${buildQuery(options)}`),
    write: (repoId: string, input: RepoWriteInput): Promise<RepoWriteResult> => {
      const { path, content, base64, blob, mode, puts, ...rest } = input;
      const resolvedPuts = puts ?? (path ? [{ path, content, base64, blob, mode }] : undefined);
      return this.requestJson("POST", `/v2/repos/${encodeURIComponent(repoId)}/write`, { ...rest, ...(resolvedPuts ? { puts: resolvedPuts } : {}) });
    },
    uploadBlob: async (repoId: string, hash: string, data: RepoBlobUploadData, opts?: RepoBlobUploadOptions): Promise<RepoBlobUploadResult> => {
      const size = typeof data === "function" ? opts?.size : data.byteLength;
      if (!Number.isSafeInteger(size) || size === undefined || size < 0) {
        throw new CamelRunError("Streaming uploadBlob requires opts.size", { code: "invalid_request" });
      }
      return withRetry(
        async () => {
          const body = typeof data === "function" ? await data() : data;
          const res = await this.requestRaw("PUT", `/v2/repos/${encodeURIComponent(repoId)}/blobs/${encodeURIComponent(hash)}`, {
            headers: {
              "Content-Type": "application/octet-stream",
              "Content-Length": String(size),
            },
            body,
            ...(opts?.signal ? { signal: opts.signal } : {}),
          });
          return (await res.json()) as RepoBlobUploadResult;
        },
        { maxRetries: opts?.maxRetries, signal: opts?.signal },
      );
    },
    fork: (repoId: string, input?: RepoForkInput): Promise<RepoInfo> =>
      this.requestJson("POST", `/v2/repos/${encodeURIComponent(repoId)}/fork`, input ?? {}),
    syncFiles: async (repoId: string, files: readonly RepoSyncFileEntry[], opts: RepoSyncOptions = {}): Promise<RepoSyncResult> => {
      const concurrency = Math.max(1, Math.min(64, Math.floor(opts.concurrency ?? 16)));
      const maxRetries = opts.maxRetries ?? 5;
      const targetRef = opts.ref || "refs/heads/main";
      const uploadedHashes = new Set<string>();
      const cachedHashes = new Map<string, string>();
      const localPaths = new Set(files.map((f) => f.path));
      const filesTotal = files.length;
      const bytesTotal = files.reduce((sum, f) => sum + f.size, 0);
      const maxAttempts = opts.expectedCommit ? 1 : 3;

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        let filesDone = 0;
        let bytesDone = 0;
        const emit = () => opts.onProgress?.({
          filesDone: Math.min(filesTotal, filesDone),
          filesTotal,
          bytesDone: Math.min(bytesTotal, bytesDone),
          bytesTotal,
        });
        emit();

        let commitChain = Promise.resolve();
        let commitPending = false;
        let commitError: unknown = null;
        try {
          const lsRes = await withRetry(() => this.repos.ls(repoId, { ...(opts.ref ? { at: opts.ref } : {}), recursive: true }), { maxRetries, signal: opts.signal });
          let headCommit = opts.expectedCommit ?? lsRes.commit;
          const remoteMap = new Map(lsRes.entries.filter((e) => e.type !== "dir").map((e) => [e.path, e]));
          const deletes = [...remoteMap.keys()].filter((p) => !localPaths.has(p));
          let uploaded = 0, inline = 0, unchanged = 0, chunks = 0;

          const enqueueWrite = (batch: { puts: RepoPutFile[]; deletes: string[] }) => {
            const prev = commitChain;
            commitPending = true;
            const next = prev.then(async () => {
              if (commitError) return;
              chunks++;
              const writeRes = await withRetry(() => this.repos.write(repoId, {
                ref: targetRef,
                ...(headCommit ? { expectedCommit: headCommit } : {}),
                message: opts.message ?? "sync files",
                ...(batch.puts.length ? { puts: batch.puts } : {}),
                ...(batch.deletes.length ? { deletes: batch.deletes } : {}),
              }), { maxRetries, signal: opts.signal });
              headCommit = writeRes.commit;
            }).catch((err) => { commitError ??= err; }).finally(() => { if (commitChain === next) commitPending = false; });
            commitChain = next;
          };

          let curPuts: RepoPutFile[] = [], curDeletes: string[] = [], curBytes = 128;
          const flush = async () => {
            if (!curPuts.length && !curDeletes.length) return;
            const batch = { puts: curPuts, deletes: curDeletes };
            curPuts = []; curDeletes = []; curBytes = 128;
            if (commitPending) await commitChain;
            enqueueWrite(batch);
          };
          const pack = async (kind: "put" | "del", item: RepoPutFile | string) => {
            const sz = sdkTextEncoder.encode(JSON.stringify(item)).byteLength + 2;
            while (curBytes > 128 && curBytes + sz > SYNC_MAX_BATCH_BYTES) {
              if (commitError) throw commitError;
              if (commitPending) { await commitChain; continue; } // F5: backpressure caps in-memory batches.
              await flush();
            }
            if (kind === "put") curPuts.push(item as RepoPutFile); else curDeletes.push(item as string);
            curBytes += sz;
          };

          const blobPuts: RepoPutFile[] = [];
          const blobInFlight = new Map<string, Promise<void>>();
          let cursor = 0, failed = false;
          await Promise.all(
            Array.from({ length: Math.min(concurrency, Math.max(1, files.length)) }, async () => {
              try {
                while (!failed && !commitError && cursor < files.length) {
                  const entry = files[cursor++]!;
                  const mode = entry.mode ?? 0o644;
                  const hash = cachedHashes.get(entry.path) ?? await entry.hash();
                  cachedHashes.set(entry.path, hash);
                  if (failed || commitError) return;
                  const remote = remoteMap.get(entry.path);
                  if (remote && remote.type === "file" && remote.hash === hash && remote.mode === mode) {
                    unchanged++;
                  } else if (entry.size >= SYNC_BLOB_THRESHOLD_BYTES) {
                    if (!uploadedHashes.has(hash)) {
                      let p = blobInFlight.get(hash);
                      if (!p) {
                        p = this.repos.uploadBlob(repoId, hash, () => entry.open(), { size: entry.size, maxRetries, signal: opts.signal })
                          .then(() => { uploadedHashes.add(hash); });
                        blobInFlight.set(hash, p);
                      }
                      await p;
                    }
                    blobPuts.push({ path: entry.path, blob: hash, mode });
                    uploaded++;
                  } else {
                    const bytes = await readAllBytes(await entry.open());
                    await pack("put", { path: entry.path, base64: bytesToBase64(bytes), mode });
                    inline++;
                  }
                  filesDone++; bytesDone += entry.size; emit();
                }
              } catch (err) {
                failed = true;
                throw err;
              }
            }),
          );
          if (commitError) throw commitError;

          // All large blobs are in R2 and LineageDO; commit deletes and blob-referenced puts after workers settle.
          for (const d of deletes) await pack("del", d);
          for (const p of blobPuts) await pack("put", p);
          await flush();
          await commitChain;
          if (commitError) throw commitError;

          filesDone = filesTotal; bytesDone = bytesTotal; emit();
          return { repoId, ref: targetRef, commit: headCommit, uploaded, inline, deleted: deletes.length, unchanged, chunks };
        } catch (err) {
          await commitChain.catch(() => {});
          if (err instanceof CamelRunError && err.status === 409 && attempt + 1 < maxAttempts) continue;
          throw err;
        }
      }
      throw new CamelRunError("Repository write conflicted repeatedly during syncFiles", { code: "conflict", status: 409 });
    },
    restore: (repoId: string, input: { targetCommit: string; ref?: string; expectedCommit?: string; holder?: string; message?: string }): Promise<{ commit: string; tree: string }> =>
      this.requestJson("POST", `/v2/repos/${encodeURIComponent(repoId)}/restore`, input),
    updateRef: (repoId: string, input: RepoUpdateRefInput): Promise<RepoUpdateRefResult> =>
      this.requestJson("POST", `/v2/repos/${encodeURIComponent(repoId)}/refs`, input),
    leaseRef: (repoId: string, input: RepoLeaseRefInput): Promise<RepoLeaseRefResult> =>
      this.requestJson("POST", `/v2/repos/${encodeURIComponent(repoId)}/lease`, input),
    diff: (repoId: string, options: RepoDiffOptions): Promise<RepoDiffResult> => {
      const q = buildQuery({
        from: options.from,
        to: options.to,
        path: options.path,
        statOnly: options.statOnly !== undefined ? (options.statOnly ? 1 : 0) : undefined,
        maxBytes: options.maxBytes,
        contextLines: options.contextLines,
      });
      return this.requestJson("GET", `/v2/repos/${encodeURIComponent(repoId)}/diff${q}`);
    },
    ls: async (repoId: string, options?: { at?: string; path?: string; recursive?: boolean; glob?: string }): Promise<{ commit: string; entries: RepoEntry[] }> => {
      const q = buildQuery({ at: options?.at, path: options?.path, recursive: options?.recursive !== undefined ? (options.recursive ? 1 : 0) : undefined, glob: options?.glob });
      const res = await this.requestJson<unknown>("GET", `/v2/repos/${encodeURIComponent(repoId)}/ls${q}`);
      return Array.isArray(res) ? { commit: "", entries: res as RepoEntry[] } : (res as { commit: string; entries: RepoEntry[] });
    },
    grep: (repoId: string, input: { pattern: string; at?: string; pathPrefix?: string; maxMatches?: number }): Promise<{ commit: string; matches: RepoGrepMatch[]; warning?: string }> =>
      this.requestJson("POST", `/v2/repos/${encodeURIComponent(repoId)}/grep`, input),
    history: async (repoId: string, options?: { ref?: string; limit?: number }): Promise<{ commits: RepoCommit[] }> => {
      const res = await this.requestJson<unknown>("GET", `/v2/repos/${encodeURIComponent(repoId)}/history${buildQuery(options ?? {})}`);
      return Array.isArray(res) ? { commits: res as RepoCommit[] } : (res as { commits: RepoCommit[] });
    },
    tokens: {
      create: (repoId: string, input: RepoTokenCreateInput): Promise<RepoTokenCreated> =>
        this.requestJson("POST", `/v2/repos/${encodeURIComponent(repoId)}/tokens`, input),
      list: async (repoId: string, options?: { includeRevoked?: boolean }): Promise<RepoTokenSummary[]> =>
        unwrapArray<RepoTokenSummary>(
          await this.requestJson(
            "GET",
            `/v2/repos/${encodeURIComponent(repoId)}/tokens${buildQuery({
              includeRevoked: options?.includeRevoked ? 1 : undefined,
            })}`,
          ),
          "tokens",
        ),
      revoke: (repoId: string, tokenId: string): Promise<RepoTokenRevokeResult> =>
        this.requestJson("DELETE", `/v2/repos/${encodeURIComponent(repoId)}/tokens/${encodeURIComponent(tokenId)}`),
    },
  };

  private listAgents(): Promise<AgentSummary[]>;
  private listAgents(options: ListAgentsOptions): Promise<AgentListPage>;
  private async listAgents(options?: ListAgentsOptions): Promise<AgentSummary[] | AgentListPage> {
    if (options) {
      const query = buildQuery({ ...options, limit: options.limit ?? 50 });
      return this.requestJson("GET", `/v2/agents${query}`);
    }
    return unwrapArray<AgentSummary>(await this.requestJson("GET", "/v2/agents"), "agents");
  }

  readonly agents = {
    upsert: async (key: string, config: AgentConfig & { prompt?: string }, options?: UpsertOptions & TraceOptions): Promise<AgentHandle> => {
      const localTools = (config.tools ?? []).filter(isLocalTool);
      const wireTools = config.tools?.map(toWireToolDefinition);
      const summary = await this.requestJson<AgentSummary>(
        "PUT", `/v2/agents/${encodeURIComponent(key)}`, { ...config, ...(wireTools ? { tools: wireTools } : {}) },
        { headers: { ...traceHeaders(options?.traceparent), ...(options?.createOnly && { "If-None-Match": "*" }) } },
      );
      const handle = this.registerHandle(summary, localTools);
      if (localTools.length > 0) {
        try { await handle.ensureToolSession(); }
        catch (err) { if (!this.customFetch || this.wsImpl) throw err; }
      }
      return handle;
    },
    get: async (idOrKey: string, options?: { tools?: LocalTool<any, any>[] }): Promise<AgentHandle> => {
      const summary = await this.requestJson<AgentSummary>("GET", `/v2/agents/${encodeURIComponent(idOrKey)}`);
      const handle = this.registerHandle(summary, options?.tools);
      if (options?.tools && options.tools.length > 0) await handle.ensureToolSession();
      return handle;
    },
    list: this.listAgents.bind(this),
    /** Starts the agent's deletion (`202`, `status: "deleting"`); it finishes in the background. `wait` polls until it does. */
    delete: async (idOrKey: string, options?: AgentDeleteOptions): Promise<AgentDeletion> => {
      for (const h of this.activeHandles) {
        if (h.id === idOrKey || h.key === idOrKey) { h.close(); this.activeHandles.delete(h); }
      }
      const accepted = await this.requestJson<AgentDeletion>("DELETE", `/v2/agents/${encodeURIComponent(idOrKey)}${options?.keepRepo ? "?keepRepo=true" : ""}`);
      return options?.wait
        ? waitForAgentDeletion({ requestJson: (m, p, b, init) => this.requestJson(m, p, b, init) }, accepted, options.timeoutMs)
        : accepted;
    },
    /** `GET /v2/agents/:id/deletion`: the deletion's status, also after the agent is gone. */
    deletion: (id: string): Promise<AgentDeletion> => this.requestJson("GET", `/v2/agents/${encodeURIComponent(id)}/deletion`),
  };

  readonly runs = {
    create: <TOutput = unknown>(options: StatelessRunOptions): Promise<RunRecord<TOutput>> => this.requestJson("POST", "/v2/runs", options),
  };

  readonly swarms = {
    create: <TOutput = unknown>(input: SwarmCreateInput): Promise<SwarmSummary | SwarmDetail<TOutput>> =>
      this.requestJson("POST", "/v2/swarms", input),
    get: <TOutput = unknown>(swarmId: string, options?: SwarmGetOptions): Promise<SwarmDetail<TOutput>> =>
      this.requestJson(
        "GET",
        `/v2/swarms/${encodeURIComponent(swarmId)}${buildQuery({
          includeItems: options?.includeItems,
          limit: options?.limit,
          cursor: options?.cursor,
          status: options?.status,
        })}`,
      ),
    getItem: <TOutput = unknown>(swarmId: string, index: number, options?: SwarmGetItemOptions): Promise<SwarmItemRecord<TOutput>> =>
      this.requestJson(
        "GET",
        `/v2/swarms/${encodeURIComponent(swarmId)}/items/${encodeURIComponent(String(index))}${buildQuery({
          includeDiff: options?.includeDiff,
          diffMaxBytes: options?.diffMaxBytes,
        })}`,
      ),
    list: async (options?: SwarmListOptions): Promise<SwarmIndexEntry[]> =>
      unwrapArray<SwarmIndexEntry>(
        await this.requestJson("GET", `/v2/swarms${buildQuery({ limit: options?.limit, status: options?.status })}`),
        "swarms",
      ),
    cancel: (swarmId: string): Promise<SwarmSummary> =>
      this.requestJson("POST", `/v2/swarms/${encodeURIComponent(swarmId)}/cancel`, {}),
    delete: (swarmId: string): Promise<{ deleted: true; id: string }> =>
      this.requestJson("DELETE", `/v2/swarms/${encodeURIComponent(swarmId)}`),
    wait: async <TOutput = unknown>(swarmId: string, options?: SwarmWaitOptions): Promise<SwarmDetail<TOutput>> => {
      const pollMs = Math.max(50, options?.pollIntervalMs ?? 500);
      const deadline = options?.timeoutMs !== undefined ? Date.now() + options.timeoutMs : Number.POSITIVE_INFINITY;
      while (true) {
        if (options?.signal?.aborted) {
          throw new CamelRunError("Swarm wait aborted", { code: "aborted" });
        }
        const state = await this.swarms.get<TOutput>(swarmId, { includeItems: false });
        if (state.status !== "running") {
          if (options?.includeItems === false) return state;
          return this.swarms.get<TOutput>(swarmId, { includeItems: true, limit: options?.limit });
        }
        if (Date.now() >= deadline) {
          throw new CamelRunError(`Timed out waiting for swarm '${swarmId}'`, { code: "timeout" });
        }
        await sleep(pollMs, options?.signal);
      }
    },
  };

  readonly decisions = {
    decide: <TChoice extends string = string>(request: DecisionRequest<TChoice>): Promise<DecisionResult<TChoice>> =>
      this.requestJson("POST", "/v2/decisions", request),
  };

  readonly channels = createChannelsApi({
    requestJson: (method, path, body, init) => this.requestJson(method, path, body, init),
    requestRaw: (method, path, init) => this.requestRaw(method, path, init),
  });

  private async otelRequest(method: "GET" | "PUT" | "DELETE" | "POST", agentId?: string, input?: OtelExportInput): Promise<OtelExportView> {
    const path = method === "POST" ? "/v2/otel/test" : "/v2/otel";
    try {
      return otelView(await this.requestJson(method, path + buildQuery({ agentId }), input));
    } catch (error) {
      throw otelRequestError(error);
    }
  }

  /** Manage OTLP/HTTP trace export for the account or a single agent override. Requires admin. */
  readonly otel = {
    get: (agentId?: string) => this.otelRequest("GET", agentId),
    set: (input: OtelExportInput, agentId?: string) => this.otelRequest("PUT", agentId, input),
    delete: (agentId?: string) => this.otelRequest("DELETE", agentId),
    test: (agentId?: string) => this.otelRequest("POST", agentId),
  };

  readonly webhooks = {
    create: (input: { url: string; events?: string[]; secret?: string }): Promise<WebhookEndpoint> => this.requestJson("POST", "/v2/webhooks", input),
    list: async (): Promise<WebhookEndpoint[]> => unwrapArray<WebhookEndpoint>(await this.requestJson("GET", "/v2/webhooks"), "webhooks"),
    update: (id: string, input: WebhookUpdateInput): Promise<WebhookEndpoint> => this.requestJson("PATCH", `/v2/webhooks/${encodeURIComponent(id)}`, input),
    delete: (id: string): Promise<{ deleted: boolean }> => this.requestJson("DELETE", `/v2/webhooks/${encodeURIComponent(id)}`),
    test: (id: string): Promise<WebhookTestResult> => this.requestJson("POST", `/v2/webhooks/${encodeURIComponent(id)}/test`),
    /** Check a delivery's `X-CamelRun-Signature` and return its envelope (see `verifyWebhook`). */
    verify: verifyWebhook,
  };

  readonly media = {
    transcribe: async ({ file, ...rest }: TranscribeInput): Promise<TranscriptionResult> => {
      let audioBase64 = rest.audioBase64;
      if (!audioBase64 && file) {
        const bytes = file instanceof Uint8Array ? file : file instanceof ArrayBuffer ? new Uint8Array(file) : new Uint8Array(await file.arrayBuffer());
        audioBase64 = bytesToBase64(bytes);
      }
      return this.requestJson("POST", "/v2/transcriptions", { ...rest, ...(audioBase64 ? { audioBase64 } : {}) });
    },
    speech: async (input: SpeechInput): Promise<SpeechResult> => {
      const res = await this.requestRaw("POST", "/v2/speech", { headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) });
      const ct = res.headers.get("content-type") ?? "application/octet-stream";
      if (ct.includes("application/json")) {
        const json = (await res.json()) as Record<string, unknown>;
        const b64 = typeof json.audioBase64 === "string" ? json.audioBase64 : undefined;
        return { ...(json as unknown as SpeechResult), contentType: typeof json.contentType === "string" ? json.contentType : ct, ...(b64 ? { audio: base64ToBytes(b64) } : {}) };
      }
      const id = res.headers.get("x-media-id");
      const cost = res.headers.get("x-cost-usd");
      return {
        audio: new Uint8Array(await res.arrayBuffer()),
        contentType: ct,
        ...(id ? { id } : {}),
        ...(cost?.trim() && Number.isFinite(Number(cost)) ? { costUsd: Number(cost) } : {}),
      };
    },
    generateImage: (input: GenerateImageInput): Promise<ImageRecord> => this.requestJson("POST", "/v2/images", input),
    getImage: async (id: string): Promise<ImageRecord> => {
      const res = await this.requestRaw("GET", `/v2/images/${encodeURIComponent(id)}`);
      const ct = res.headers.get("content-type") ?? "application/octet-stream";
      return ct.includes("application/json") ? ((await res.json()) as ImageRecord) : { id, contentType: ct, data: new Uint8Array(await res.arrayBuffer()) };
    },
  };

  readonly images = {
    render: (svg: string, options?: RenderImageOptions): Promise<RenderedImage> =>
      this.requestJson("POST", "/v2/images/render", { svg, files: options?.files }),
  };

  constructor(options: CamelRunOptions = {}) {
    const env = readEnv();
    const apiKey = options.apiKey ?? env.CAMELRUN_API_KEY;
    if (apiKey === undefined) {
      throw new CamelRunError("No API key: pass apiKey, or set CAMELRUN_API_KEY", { code: "missing_api_key" });
    }
    this.baseUrl = (options.baseUrl ?? env.CAMELRUN_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.apiKey = apiKey;
    this.customFetch = Boolean(options.fetch);
    this.fetchImpl = options.fetch ?? (globalThis.fetch.bind(globalThis) as unknown as FetchLike);
    this.wsImpl = options.WebSocket;
    this.transport = {
      baseUrl: this.baseUrl, apiKey: this.apiKey, WebSocket: this.wsImpl,
      requestJson: (m, p, b, init) => this.requestJson(m, p, b, init),
      requestRaw: (m, p, init) => this.requestRaw(m, p, init),
      createHandle: (summary, localTools) => this.registerHandle(summary, localTools),
      untrackHandle: (h) => { this.activeHandles.delete(h); },
    };
  }

  me(): Promise<TenantInfo> { return this.requestJson("GET", "/v2/me"); }

  close(): void {
    for (const h of this.activeHandles) h.close();
    this.activeHandles.clear();
  }

  private registerHandle(summary: AgentSummary, localTools?: LocalTool<any, any>[]): AgentHandle {
    for (const existing of this.activeHandles) {
      if (existing.id === summary.id && existing.key === summary.key) { existing.close(); this.activeHandles.delete(existing); }
    }
    const handle = new AgentHandle(this.transport, summary, localTools);
    this.activeHandles.add(handle);
    return handle;
  }

  private async requestRaw(
    method: string,
    path: string,
    init?: { headers?: Record<string, string>; body?: string | Uint8Array | ArrayBuffer | ByteStreamLike; signal?: AbortSignal },
  ): Promise<ResponseLike> {
    const body = init?.body;
    const rawFetch = this.fetchImpl as unknown as (
      input: string,
      init?: { method?: string; headers?: Record<string, string>; body?: unknown; duplex?: "half"; signal?: AbortSignal },
    ) => Promise<ResponseLike>;
    const res = await rawFetch(`${this.baseUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${this.apiKey}`, ...(init?.headers ?? {}) },
      ...(body !== undefined ? { body, ...(isByteStream(body) ? { duplex: "half" as const } : {}) } : {}),
      ...(init?.signal ? { signal: init.signal } : {}),
    });
    if (!res.ok) await throwHttpError(res, path);
    return res;
  }

  private async requestJson<T>(method: string, path: string, body?: unknown, init?: { headers?: Record<string, string>; signal?: AbortSignal }): Promise<T> {
    const headers: Record<string, string> = { ...(init?.headers ?? {}) };
    const encoded = body !== undefined ? ((headers["Content-Type"] = "application/json"), JSON.stringify(body)) : undefined;
    const res = await this.requestRaw(method, path, { headers, body: encoded, signal: init?.signal });
    const text = await res.text();
    return text ? (JSON.parse(text) as T) : ({} as T);
  }
}
