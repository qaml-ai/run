/** Available by default in codemode. An agent's builtinTools allowlist must include each full helper name. */
declare namespace camelrun {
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
declare namespace tools {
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
