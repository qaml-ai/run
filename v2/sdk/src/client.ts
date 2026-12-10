import { AgentHandle, waitForAgentDeletion, type AgentTransport } from "./agent.ts";
import { isLocalTool, toWireToolDefinition } from "./tools.ts";
import { createChannelsApi } from "./channels.ts";
import { verifyWebhook } from "./webhooks.ts";
import {
  CamelRunError, type AccountSettings, type AddCreditsInput, type AgentConfig, type AgentDeleteOptions, type AgentDeletion, type AgentDefinition, type AgentListPage, type AgentSummary, type ListAgentsOptions,
  type ApiToken, type BillingInfo, type BillingOptions, type CamelRunAdminOptions, type CamelRunOptions, type CreatedTenant, type CreateTenantOptions, type CreateTokenInput,
  type DecisionRequest, type DecisionResult, type DefinitionConfig, type DockerfileTranslation, type FetchLike, type SandboxLayout,
  type GenerateImageInput, type ImageRecord, type ListModelsOptions, type ListSkillsOptions, type ModelInfo, type RenderImageOptions, type RenderedImage, type LocalTool, type ProviderConfig, type RepoCommit,
  type RepoDiffOptions, type RepoDiffResult, type RepoEntry, type RepoGrepMatch, type RepoInfo, type RepoLeaseRefInput,
  type RepoLeaseRefResult, type RepoReadResult, type RepoTokenCreateInput, type RepoTokenCreated, type RepoTokenRevokeResult, type RepoTokenSummary, type RepoUpdateRefInput, type RepoUpdateRefResult,
  type RepoWriteInput, type RepoWriteResult, type ResponseLike, type RunRecord, type SkillRecord, type SkillSummary, type SkillUpsertInput, type SpeechInput,
  type SpeechResult, type StatelessRunOptions, type SwarmCreateInput, type SwarmDetail, type SwarmGetOptions, type SwarmIndexEntry, type SwarmItemRecord, type SwarmListOptions, type SwarmSummary, type SwarmWaitOptions, type TenantInfo, type TranscribeInput,
  type TranscriptionResult, type UpsertOptions, type WebhookEndpoint, type WebhookTestResult, type WebhookUpdateInput, type WebSocketConstructorLike,
} from "./types.ts";

export const DEFAULT_BASE_URL = "https://run.camelai.com";

/** `process.env` where there is one (Node, Bun, Deno); nothing in browsers and Workers. */
function readEnv(): Record<string, string | undefined> {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  return proc?.env ?? {};
}

function buildQuery(params: Record<string, string | number | boolean | undefined>): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) qs.set(k, String(v));
  const s = qs.toString();
  return s ? `?${s}` : "";
}

function encodeSkillSlug(slug: string): string {
  return slug
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function unwrapList<T>(res: unknown, key: string): T[] {
  if (Array.isArray(res)) return res as T[];
  if (res && typeof res === "object") {
    const obj = res as Record<string, unknown>;
    if (Array.isArray(obj[key])) return obj[key] as T[];
    if (Array.isArray(obj.items)) return obj.items as T[];
  }
  return [];
}

function bytesToBase64(bytes: Uint8Array): string {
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

async function throwHttpError(res: ResponseLike, fallbackPath: string): Promise<never> {
  const raw = await res.text().catch(() => "");
  let code = `http_${res.status}`;
  let message = raw || `Request to ${fallbackPath} failed with status ${res.status}`;
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as { error?: { code?: string; message?: string } | string; message?: string };
      if (parsed.error && typeof parsed.error === "object") {
        if (parsed.error.code) code = parsed.error.code;
        if (parsed.error.message) message = parsed.error.message;
      } else if (typeof parsed.error === "string") message = parsed.error;
      else if (typeof parsed.message === "string") message = parsed.message;
    } catch {}
  }
  throw new CamelRunError(message, { code, status: res.status });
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
    list: async (): Promise<ApiToken[]> => unwrapList<ApiToken>(await this.requestJson("GET", "/v2/tokens"), "tokens"),
    delete: (id: string): Promise<{ deleted: boolean }> => this.requestJson("DELETE", `/v2/tokens/${encodeURIComponent(id)}`),
  };

  readonly settings = {
    get: (): Promise<AccountSettings> => this.requestJson("GET", "/v2/settings"),
    update: (patch: { defaultModel?: string | null; setup?: "skipped" | "done" | null }): Promise<AccountSettings> => this.requestJson("PATCH", "/v2/settings", patch),
  };

  readonly models = {
    list: async (options?: ListModelsOptions): Promise<ModelInfo[]> =>
      unwrapList<ModelInfo>(await this.requestJson("GET", `/v2/models${buildQuery({ provider: options?.provider, include: options?.includeUnavailable ? "unavailable" : undefined, keyScope: options?.keyScope })}`), "models"),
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
    list: async (): Promise<AgentDefinition[]> => unwrapList<AgentDefinition>(await this.requestJson("GET", "/v2/definitions"), "definitions"),
    delete: (slug: string): Promise<{ deleted: boolean }> => this.requestJson("DELETE", `/v2/definitions/${encodeURIComponent(slug)}`),
  };

  readonly skills = {
    upsert: (slug: string, input: SkillUpsertInput): Promise<SkillSummary> =>
      this.requestJson("PUT", `/v2/skills/${encodeSkillSlug(slug)}`, input),
    list: async (options?: ListSkillsOptions): Promise<SkillSummary[]> =>
      unwrapList<SkillSummary>(await this.requestJson("GET", `/v2/skills${buildQuery({ prefix: options?.prefix, tag: options?.tag })}`), "skills"),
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
    list: async (): Promise<RepoInfo[]> => unwrapList<RepoInfo>(await this.requestJson("GET", "/v2/repos"), "repos"),
    get: (repoId: string): Promise<RepoInfo> => this.requestJson("GET", `/v2/repos/${encodeURIComponent(repoId)}`),
    delete: (repoId: string): Promise<{ deleted: boolean }> => this.requestJson("DELETE", `/v2/repos/${encodeURIComponent(repoId)}`),
    read: (repoId: string, options: { path: string; at?: string; offset?: number; limit?: number }): Promise<RepoReadResult> =>
      this.requestJson("GET", `/v2/repos/${encodeURIComponent(repoId)}/files${buildQuery(options)}`),
    write: (repoId: string, input: RepoWriteInput): Promise<RepoWriteResult> => {
      const { path, content, base64, mode, puts, ...rest } = input;
      const resolvedPuts = puts ?? (path ? [{ path, content, base64, mode }] : undefined);
      return this.requestJson("POST", `/v2/repos/${encodeURIComponent(repoId)}/write`, { ...rest, ...(resolvedPuts ? { puts: resolvedPuts } : {}) });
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
    grep: (repoId: string, input: { pattern: string; at?: string; pathPrefix?: string; maxMatches?: number }): Promise<{ commit: string; matches: RepoGrepMatch[] }> =>
      this.requestJson("POST", `/v2/repos/${encodeURIComponent(repoId)}/grep`, input),
    history: async (repoId: string, options?: { ref?: string; limit?: number }): Promise<{ commits: RepoCommit[] }> => {
      const res = await this.requestJson<unknown>("GET", `/v2/repos/${encodeURIComponent(repoId)}/history${buildQuery(options ?? {})}`);
      return Array.isArray(res) ? { commits: res as RepoCommit[] } : (res as { commits: RepoCommit[] });
    },
    tokens: {
      create: (repoId: string, input: RepoTokenCreateInput): Promise<RepoTokenCreated> =>
        this.requestJson("POST", `/v2/repos/${encodeURIComponent(repoId)}/tokens`, input),
      list: async (repoId: string, options?: { includeRevoked?: boolean }): Promise<RepoTokenSummary[]> =>
        unwrapList<RepoTokenSummary>(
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
    return unwrapList<AgentSummary>(await this.requestJson("GET", "/v2/agents"), "agents");
  }

  readonly agents = {
    upsert: async (key: string, config: AgentConfig, options?: UpsertOptions): Promise<AgentHandle> => {
      const localTools = (config.tools ?? []).filter(isLocalTool);
      const wireTools = config.tools?.map(toWireToolDefinition);
      const summary = await this.requestJson<AgentSummary>(
        "PUT", `/v2/agents/${encodeURIComponent(key)}`, { ...config, ...(wireTools ? { tools: wireTools } : {}) },
        options?.createOnly ? { headers: { "If-None-Match": "*" } } : undefined,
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
    getItem: <TOutput = unknown>(swarmId: string, index: number): Promise<SwarmItemRecord<TOutput>> =>
      this.requestJson("GET", `/v2/swarms/${encodeURIComponent(swarmId)}/items/${encodeURIComponent(String(index))}`),
    list: async (options?: SwarmListOptions): Promise<SwarmIndexEntry[]> =>
      unwrapList<SwarmIndexEntry>(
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
        await new Promise<void>((resolve) => {
          const onAbort = () => { clearTimeout(timer); resolve(); };
          const timer = setTimeout(() => { options?.signal?.removeEventListener("abort", onAbort); resolve(); }, pollMs);
          options?.signal?.addEventListener("abort", onAbort, { once: true });
        });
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

  readonly webhooks = {
    create: (input: { url: string; events?: string[]; secret?: string }): Promise<WebhookEndpoint> => this.requestJson("POST", "/v2/webhooks", input),
    list: async (): Promise<WebhookEndpoint[]> => unwrapList<WebhookEndpoint>(await this.requestJson("GET", "/v2/webhooks"), "webhooks"),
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
      return { audio: new Uint8Array(await res.arrayBuffer()), contentType: ct };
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

  private async requestRaw(method: string, path: string, init?: { headers?: Record<string, string>; body?: string; signal?: AbortSignal }): Promise<ResponseLike> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${this.apiKey}`, ...(init?.headers ?? {}) },
      ...(init?.body !== undefined ? { body: init.body } : {}),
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
