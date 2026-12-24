import type { Static } from "@earendil-works/pi-schema";

/**
 * QuickJS has no Intl. The host formats an instant using IANA time zones and DST.
 * @example await formatDateTime(new Date(), "en-GB", {timeZone: "Europe/Madrid", timeStyle: "short"})
 */
export declare function formatDateTime(
  date: Date | string | number, locales?: string | string[], options?: Intl.DateTimeFormatOptions,
): Promise<string>;

/** Available by default in codemode. An agent's builtinTools allowlist must include each full helper name. */
export declare namespace camelrun {
  type ScriptInput<T> = Omit<T, "keyScope" | "actor" | "subject">;
  /** Requires camelrun.decide when builtinTools is set. Defaults to cloudflare/clef-2. */
  function decide(input: ScriptInput<import("../decisions.ts").DecisionRequest>): Promise<import("../decisions.ts").DecisionResponse>;
  function decide(input: ScriptInput<import("../decisions.ts").StructuredDecisionRequest>): Promise<import("../decisions.ts").StructuredDecisionResponse>;
  function decide(input: ScriptInput<import("../decisions.ts").StructuredDecisionBatchRequest>): Promise<import("../decisions.ts").StructuredDecisionBatchResponse>;

  type EmbeddedFile = string | { content_type: string; base64: string; rotation?: 0 | 90 | 180 | 270 };
  /** Requires camelrun.extract when builtinTools is set. */
  function extract(input: {
    model?: "cloudflare/clairic" | "cloudflare/clairic-flash";
    state?: string;
    images?: EmbeddedFile[];
    documents?: EmbeddedFile[];
    fields: Record<string, { type: string; [option: string]: unknown }>;
    reference_date?: string;
    options?: Record<string, unknown>;
    maxUsd?: number;
  }): Promise<{
    model: string;
    host: "cloudflare";
    answers: Record<string, { type: string; value: unknown; [key: string]: unknown }>;
    truncated: boolean;
    state_text?: string;
    usage: { input_tokens: number; output_tokens: number; passes?: number; [key: string]: number | undefined };
    costUsd: number;
    ms: number;
  }>;
}

/**
 * Only enabled tools are present. Pi renders the same input schemas in the prompt and describeTool().
 * All four return JSON text. Use JSON.parse(await tools.web_fetch({url})) to read a WebPageResult.
 * Routing is automatic. Network and domain limits apply to input URLs, redirects and returned links.
 */
export declare namespace tools {
  /** Discovery alias for api() when no tool named help is registered. */
  function help(query?: string | Record<string, unknown>): Promise<string>;
  /** Describe an MCP tool by its full name or an unambiguous short name. */
  function mcp(name: string): Promise<string>;
  /** Run the tool. Pass {} for a tool without parameters. */
  function mcp(name: string, args: Record<string, unknown>): Promise<unknown>;

  type WebParameters = typeof import("./web/codemode.ts").webParameters;
  type WebInput<K extends keyof WebParameters> = import("@earendil-works/pi-schema").Static<WebParameters[K]>;
  type Scraper = import("../types.ts").WebProvider;
  interface WebResult<P = Scraper> {
    provider: P;
    sources: string[];
    truncated: boolean;
    usage: { credits?: number };
  }
  interface WebSearchResult extends WebResult<Scraper | import("./web/search.ts").SearchProviderId | null> {
    query: string;
    items: import("./web/search.ts").SearchHit[];
    results: WebSearchResult["items"];
    key?: "account";
    answeredBy?: string;
    fallbackFrom?: import("./web/search.ts").SearchFailure[];
    userLocation?: import("./web/search.ts").SearchOutcome["userLocation"];
    note?: string;
  }
  interface WebPage { url: string; status: number; contentType: string; body: string }
  interface WebPageResult extends WebResult<Scraper | "direct">, WebPage { pages: [WebPage]; note?: string }
  interface WebExtractResult<T = unknown> extends WebResult { data: T }
  interface WebScreenshotResult extends WebResult { urls: string[]; width: number; height: number; path?: string }

  /** Parse as WebSearchResult. items and results contain the same filtered hits. */
  function web_search(args: WebInput<"web_search">): Promise<string>;
  /** Parse as WebPageResult. A restricted fetch checks every hop directly. */
  function web_fetch(args: WebInput<"web_fetch">): Promise<string>;
  /** Parse as WebExtractResult. Supply url even though the wire schema allows omission. */
  function web_extract(args: WebInput<"web_extract">): Promise<string>;
  /** Parse as WebScreenshotResult. The PNG is attached to the model response separately. */
  function web_screenshot(args: WebInput<"web_screenshot">): Promise<string>;
}

/**
 * Available with web_fetch. Direct public GET, 5 validated redirects, 30 s and 15 MiB.
 * For web pages, listings, page content or page image URLs use tools.web_fetch (Markdown),
 * tools.web_extract({url, schema}) or tools.web_screenshot when enabled.
 * Use plain fetch for downloading binaries/bytes and JSON APIs. Check ok and read the body once.
 * @example
 * const getPhoto = fetch;
 * const response = await getPhoto("https://example.org/photo.jpg");
 * if (!response.ok) throw Error(String(response.status));
 * const path = "photo.jpg";
 * await fs.writeFile(path, await response.arrayBuffer());
 * image(await tools.read(path));
 */
export declare function fetch(url: string | URL): Promise<CodemodeResponse>;
export declare const Response: {
  new(body?: string | ArrayBuffer | Uint8Array | null, init?: ResponseInit): CodemodeResponse;
  json(data: unknown, init?: ResponseInit): CodemodeResponse;
  error(): CodemodeResponse;
};
export interface CodemodeResponse extends Pick<Response, "ok" | "status" | "statusText" | "url" | "bodyUsed" | "arrayBuffer" | "text" | "json"> {
  readonly hint?: string;
  readonly headers: Pick<Headers, "get" | "has" | "entries" | "keys" | "values" | typeof Symbol.iterator>;
  blob(): Promise<Pick<Blob, "size" | "type" | "arrayBuffer" | "text">>;
}
export declare namespace fs {
  type Content = string | Uint8Array | ArrayBuffer;
  function writeFile(path: string, content: Content): Promise<import("../camelfs.ts").CamelFsWriteResponse>;
  function stat(path: string): Promise<{ type: "file" | "dir" | "symlink"; size: number; mtimeMs?: number }>;
  /** Repo directories appear with their first file. */
  function mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
  function unlink(path: string, options?: { force?: boolean }): Promise<void>;
  const rm: typeof unlink;
  /** For a missing repo file, check the parent with await fs.readdir("uploads/web") or await fs.readdir("") for the root. */
  function readFile(path: string): Promise<string>;
  /** Immediate children, including live bash scratch files under /tmp. */
  function readdir(path: string): Promise<Pick<import("../camelfs.ts").CamelFsLsEntry, "path" | "type" | "size">[]>;
  const list: typeof readdir;
}
export declare namespace tools {
  /**
   * List tenant runs newest first with status, configuration, usage and timing. Continue with nextCursor.
   * Filters: agent, status, model, errorCode, errorLayer, errorCategory, tool, configHash, definitionSlug, actor, userId, goal, goalHit, userFirstSeenSince, userFirstSeenUntil, since, until, limit, cursor.
   */
  function query_runs(input: import("../runs-observability.ts").QueryRunsInput): Promise<import("../runs-observability.ts").RunsListResponse>;
  /**
   * Summarize tenant runs by model, agent, configHash, errorCode, UTC day, actor or userId over the last 30 days by default.
   * Filters: agent, status, model, errorCode, errorLayer, errorCategory, tool, configHash, definitionSlug, actor, userId, goal, goalHit, userFirstSeenSince, userFirstSeenUntil, since, until, limit, groupBy, days.
   */
  function summarize_runs(input: import("../runs-observability.ts").SummarizeRunsInput): Promise<import("../runs-observability.ts").RunsSummaryResponse>;
  function query_admission_events(args: import("../admission-events.ts").AdmissionQuery): Promise<import("../admission-events.ts").AdmissionPage>;
  function summarize_admission_events(args: import("../admission-events.ts").AdmissionSummaryQuery): Promise<import("../admission-events.ts").AdmissionSummary>;

  /**
   * Group tenant errors across api, admission, model, tool, harness and delivery layers with recovered counts and example runs.
   * Filters: layer, category, tool, model, agentId, actor, userId, recovered, since, until, limit, offset.
   */
  function query_issues(input: import("../observability/issues.ts").IssuesQueryInput): Promise<import("../observability/issues.ts").IssuesResponse>;
  /**
   * Run a read-only SELECT on tenant Iceberg tables. Aggregate in SQL and check coverage. Default 100 rows, max 1000.
   * Filters: sql, limit, schemaVersion.
   * @example
   * const result = await tools.query_sql({ sql: "SELECT tool_name, COUNT(*) AS failures FROM calls WHERE call_kind = 'tool' AND ok = FALSE GROUP BY 1 ORDER BY failures DESC" });
   * text({ rows: result.rows, coverage: result.coverage });
   */
  function query_sql(input: import("../observability/sql-query.ts").SqlQueryInput): Promise<import("../observability/sql-query.ts").SqlQueryResponse>;

  type ObservabilityReply<K extends keyof typeof import("../runs-observability.ts")> =
    (typeof import("../runs-observability.ts"))[K] extends (...args: never[]) => infer R ? R : never;
  /**
   * List users by activity or conversion, or get one user by userId.
   * Filters: action, userId, firstSeenSince, firstSeenUntil, lastSeenSince, lastSeenUntil, goal, goalHit, limit, cursor.
   */
  function users_read(input: {
    action: "list" | "get"; userId?: string; firstSeenSince?: string | number; firstSeenUntil?: string | number;
    lastSeenSince?: string | number; lastSeenUntil?: string | number;
    goal?: string; goalHit?: boolean; limit?: number; cursor?: string;
  }): ObservabilityReply<"listTenantUsers" | "getTenantUser">;
  /**
   * Link aliases, unlink one alias or purge a user and their observability data with confirm=true.
   * Filters: action, userId, aliases, alias, confirm.
   */
  function users_write(input: {
    action: "link" | "unlink" | "purge"; userId: string; aliases?: string[]; alias?: string; confirm?: boolean;
  }): ObservabilityReply<"linkTenantUserAliases" | "unlinkTenantUserAlias" | "purgeTenantUser">;
  /**
   * List goal definitions or get one by slug.
   * Filters: action, slug, agent, enabled.
   */
  function goals_read(input: {
    action: "list" | "get"; slug?: string; agent?: string; enabled?: boolean;
  }): ObservabilityReply<"listTenantGoals" | "getTenantGoal">;
  /**
   * Set a goal with a matcher or delete it by slug.
   * Filters: action, slug, name, description, agent, enabled, matcher.
   */
  function goals_write(input: {
    action: "set" | "delete"; slug: string; name?: string; description?: string; agent?: string; enabled?: boolean;
    matcher?: import("../lib/goal-matcher.ts").GoalMatcher | Record<string, unknown>;
  }): ObservabilityReply<"upsertTenantGoal" | "deleteTenantGoal">;
  /**
   * List customer events newest first. Continue with nextCursor.
   * Filters: name, actor, userId, agent, runId, since, until, limit, cursor.
   */
  function events_list(input: {
    name?: string; actor?: string; userId?: string; agent?: string; runId?: string;
    since?: string | number; until?: string | number; limit?: number; cursor?: string;
  }): ObservabilityReply<"listTenantEvents">;
  /**
   * Record a customer event for an actor. Use dedupeId for retries.
   * Filters: name, actor, agent, runId, timestamp, properties, dedupeId.
   */
  function events_record(input: {
    name: string; actor: string; agent?: string; runId?: string; timestamp?: number;
    properties?: Record<string, unknown>; dedupeId?: string;
  }): ObservabilityReply<"recordTenantEvent">;

  function read(args: { path: string; offset?: number; limit?: number; at?: string }): Promise<string>;
  /** Apply a V4A patch to workspace files on supported GPT models. */
  function apply_patch(args: string | { patch: string }): Promise<string>;
  function write(args: { path: string; content: fs.Content }): Promise<string>;
  /** For a workspace image, returns a data URL suitable for image(). */
  function read(path: string): Promise<string>;
}

export declare namespace tools {
  /** Delegation tools return JSON text. Parse it with JSON.parse to read the indicated result. */
  type JsonText<T> = string & { readonly __parsedType?: T };
  interface SpawnAgentResult {
    id: string;
    childAgentId: string;
    childKey: string;
    runId: string;
    status: import("../types.ts").RunStatus;
    branch: string;
    repoId?: string;
    branchNote?: string;
  }
  interface DelegateResult extends SpawnAgentResult {
    text: string;
    output: unknown;
    filesChanged: string[];
    collected?: string[];
    error?: import("../types.ts").RunErrorShape;
  }
  /** A timeout leaves the child running or queued. Repeat the wait with the same runId and collect options. */
  type WaitAgentResult = { childId: string; runId: string; branch?: string } & (
    | { status: "running" | "queued"; timedOut: true; elapsedMs: number }
    | (import("../types.ts").RunRecord & {
        timedOut?: false;
        status: Exclude<import("../types.ts").RunStatus, "running" | "queued">;
        repoId?: string;
        branchNote?: string;
        /** Branch head observed on completion. Use this revision to re-read before merging. */
        headCommit?: string;
        collected?: string[];
      })
  );
  function delegate(args: Static<typeof import("./extensions.ts").DELEGATE_PARAMETERS>): Promise<JsonText<DelegateResult>>;
  function spawn_agent(args: Static<typeof import("./extensions.ts").SPAWN_AGENT_PARAMETERS>): Promise<JsonText<SpawnAgentResult>>;
  function wait_agent(args: Static<typeof import("./extensions.ts").WAIT_AGENT_PARAMETERS>): Promise<JsonText<WaitAgentResult>>;

  type CompactSwarmItem = import("../swarm/extension.ts").CompactSwarmItem;
  interface SwarmBatchResult {
    swarmId: string;
    status: import("../swarm/types.ts").SwarmStatus;
    counts: import("../swarm/types.ts").SwarmProgress;
    costUsd: number;
    budgetExceeded: boolean;
    results: CompactSwarmItem[];
    compacted?: boolean;
    omittedResults?: number;
    note?: string;
  }
  function map_agents(args: Static<typeof import("../swarm/extension.ts").MAP_AGENTS_PARAMETERS>): Promise<SwarmBatchResult>;
  function run_agents(args: Static<typeof import("../swarm/extension.ts").RUN_AGENTS_PARAMETERS>): Promise<SwarmBatchResult>;
  type SwarmResultArgs = Static<typeof import("../swarm/extension.ts").GET_SWARM_RESULT_PARAMETERS>;
  function get_swarm_result(args: SwarmResultArgs & { index: number }): Promise<import("../swarm/types.ts").SwarmItemRecord>;
  function get_swarm_result(args: SwarmResultArgs & { index?: undefined }): Promise<import("../swarm/types.ts").SwarmDetail>;
  function get_swarm_result(args: SwarmResultArgs): Promise<import("../swarm/types.ts").SwarmItemRecord | import("../swarm/types.ts").SwarmDetail>;
  function run_workflow(args: Static<typeof import("./engine-extensions.ts").RUN_WORKFLOW_PARAMETERS>): Promise<import("../workflows.ts").WorkflowRecord>;
}

/** Max 262,144 characters of JSON per value. Store only extracted data. Changes commit on success. */
export declare function store(key: string, value: unknown): void;
/** Missing keys return undefined. Max 262,144 characters of JSON per value, store only extracted data. */
export declare function load(key: string): unknown;
