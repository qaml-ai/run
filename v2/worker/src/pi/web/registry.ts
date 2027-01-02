import { assertSafeFetchUrl } from "../../browser.ts";
import { EGRESS_DEADLINES } from "../../lib/egress.ts";
import { assertUrlHostAllowed, type NetworkPolicy } from "../../lib/network-policy.ts";
import type { Fetcher } from "../../lib/no-redirect.ts";
import { fetchChecked, FetchError, withTimeout } from "../../lib/reliable.ts";
import { domainRefusal, urlNotAllowed, type WebToolsPolicy } from "../../lib/web-tool-policy.ts";
import type { WebProvider } from "../../types.ts";

export const defaultOrder: WebProvider[] = ["context", "firecrawl"];
export type ScrapeCredential = (provider: WebProvider, rejected?: string) => Promise<{ token: string; oauth: boolean } | null>;
export interface WebOptions {
  scrapeTools?: readonly ("web_fetch" | "web_extract" | "web_screenshot")[];
  order?: WebProvider[];
  search?: import("./search.ts").DirectSearchProviderId;
  credential?: ScrapeCredential;
  signal?: AbortSignal;
  fetcher?: Fetcher;
  network?: NetworkPolicy;
  webTools?: WebToolsPolicy["fetch"];
  timeoutMs?: number;
  onAccepted?: (provider: WebProvider, credits?: number) => void;
}

export function validator({ network, webTools }: WebOptions) {
  return (raw: string) => {
    const url = assertSafeFetchUrl(raw);
    if (network) assertUrlHostAllowed(url, network);
    const refused = domainRefusal(webTools, url);
    if (refused) throw urlNotAllowed(refused);
    return url;
  };
}

export function restricted(o: WebOptions) {
  return !!(o.network || o.webTools?.allowedDomains || o.webTools?.blockedDomains);
}

interface Format<T> { data?: T; success?: boolean }
interface Page {
  metadata?: { url?: string; sourceURL?: string; statusCode?: number; creditsUsed?: number };
  url?: string;
}
interface Reply extends Page {
  success?: boolean;
  error?: unknown;
  key_metadata?: { credits_consumed?: number };
  creditsUsed?: number;
  results?: unknown[];
  markdown?: Format<string>;
  screenshot?: Format<string>;
  images?: Format<unknown[]>;
  json?: Format<unknown>;
  data?: Page & { web?: unknown[]; markdown?: string; screenshot?: string; images?: unknown[]; json?: unknown; creditsUsed?: number };
}

type Operation =
  | { kind: "search"; query: string; count: number; include?: string[]; exclude?: string[] }
  | { kind: "markdown"; url: string }
  | { kind: "json"; url: string; schema: object; prompt?: string }
  | { kind: "screenshot"; url: string; fullPage?: boolean; includeImages?: boolean };

function payload(provider: WebProvider, op: Operation) {
  const context = provider === "context";
  if (op.kind === "search") {
    const includeDomains = op.include?.map(d => d.split("/")[0]!);
    const excludeDomains = op.exclude?.filter(d => !d.includes("/"));
    return { query: op.query, ...(context ? { numResults: op.count } : { limit: op.count }),
      ...(includeDomains?.length ? { includeDomains } : excludeDomains?.length ? { excludeDomains } : {}) };
  }
  const url = op.url;
  if (op.kind === "markdown") return { url, formats: context ? { markdown: true } : ["markdown"] };
  if (op.kind === "json") return context
    ? { url, formats: { json: true }, jsonParams: { schema: op.schema, instructions: op.prompt } }
    : { url, formats: [{ type: "json", schema: op.schema, prompt: op.prompt }] };
  return context
    ? { url, formats: { screenshot: true, images: !!op.includeImages },
        screenshotParams: { area: op.fullPage ? "fullPage" : "viewport", format: "png" } }
    : { url, formats: [{ type: "screenshot", fullPage: !!op.fullPage }, ...(op.includeImages ? ["images"] : [])] };
}

export function rejectedStatus(status: number, body = "", incomplete = false) {
  // A job receipt or charge overrides even an HTTP failure. A gateway timeout is ambiguous.
  return !incomplete && [401, 402, 403, 429].includes(status) &&
    !/credits[_-]?(?:used|consumed)|job[_-]?id|scrapeId|"charged"\s*:\s*true/i.test(body);
}

export function refusedBeforeSend(error: unknown) {
  if (error instanceof FetchError && (error.kind !== "transport" || error.incomplete)) return false;
  const cause = (error as { cause?: { cause?: { code?: string }; code?: string } })?.cause;
  return (cause?.cause?.code ?? cause?.code) === "ECONNREFUSED";
}

/** Only definite refusals advance the paid chain. No retry after a 2xx, including decode or validation failures. */
export async function requestWeb(op: Operation, opts: WebOptions) {
  const validate = validator(opts);
  if (op.kind !== "search") {
    validate(op.url);
    if (restricted(opts)) {
      if (op.kind === "markdown") return null;
      throw new Error("Web policy requires redirect checks this provider cannot enforce. Use web_fetch.");
    }
  }
  const credential = opts.credential;
  if (!credential) return null;
  const timeoutMs = opts.timeoutMs ?? (op.kind === "screenshot" ? EGRESS_DEADLINES.webScreenshotMs : EGRESS_DEADLINES.webFetchMs / 3);
  for (const provider of opts.order ?? defaultOrder) {
    opts.signal?.throwIfAborted();
    const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(opts.signal ? [opts.signal] : [])]);
    const lookup = (rejected?: string) => withTimeout(() => credential(provider, rejected), timeoutMs, provider, { signal });
    const auth = await lookup().catch(() => {
      opts.signal?.throwIfAborted();
      throw new Error(provider + " credential lookup failed. Paid fallback stopped.");
    });
    opts.signal?.throwIfAborted();
    if (!auth) continue;
    const base = provider === "context" ? "https://api.context.dev/v1/web/" : "https://api.firecrawl.dev/v2/";
    const send = (token: string) => fetchChecked(base + (op.kind === "search" ? "search" : "scrape"), {
      fetch: opts.fetcher, label: provider, timeoutMs,
      maxBytes: op.kind === "screenshot" ? EGRESS_DEADLINES.imageDownloadBytes : EGRESS_DEADLINES.webFetchMaxBytes,
      init: { method: "POST", redirect: "manual", signal,
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify(payload(provider, op)) },
    });
    let result: Reply;
    try {
      const response = await send(auth.token).catch(async error => {
        if (!auth.oauth || !(error instanceof FetchError) || error.status !== 401 || !rejectedStatus(401, error.body, error.incomplete)) throw error;
        const refreshed = await lookup(auth.token).catch(() => null);
        if (!refreshed) throw error;
        return send(refreshed.token);
      });
      result = response.json<Reply>();
    } catch (error) {
      opts.signal?.throwIfAborted();
      if (error instanceof FetchError && ((error.status && rejectedStatus(error.status, error.body, error.incomplete)) || refusedBeforeSend(error))) continue;
      throw new Error(provider + " may have accepted the request. Paid fallback stopped.");
    }
    const credits = result?.key_metadata?.credits_consumed ?? result?.creditsUsed ?? result?.data?.creditsUsed ?? result?.data?.metadata?.creditsUsed;
    const usage = typeof credits === "number" && Number.isFinite(credits) && credits >= 0 ? { credits } : {};
    opts.onAccepted?.(provider, usage.credits);
    const page = provider === "context" ? result : result?.data;
    const status = page?.metadata?.statusCode ?? 200;
    if (!page || result.error || result.success === false || !Number.isInteger(status) || status < 200 || status >= 400) {
      throw new Error(provider + " returned an unusable response. Paid fallback stopped.");
    }
    const sources: string[] = [];
    if (op.kind !== "search") {
      for (const raw of [page.url, page.metadata?.url, page.metadata?.sourceURL, op.url]) {
        if (raw !== undefined) sources.push(validate(raw).href);
      }
    }
    const format = op.kind === "search" ? undefined : result[op.kind];
    if (format?.success === false) throw new Error(provider + " could not produce the requested format");
    return { provider, usage, status, sources: [...new Set(sources)], result };
  }
}

export async function fetchMarkdown(url: string, opts: WebOptions) {
  const answer = await requestWeb({ kind: "markdown", url }, opts);
  if (!answer) return null;
  const { result, provider, sources, status, usage } = answer;
  const body = provider === "context" ? result.markdown?.data : result.data?.markdown;
  if (typeof body !== "string" || !body.trim()) return null;
  return { provider, sources, usage, url: sources[0]!, status, contentType: "text/markdown", body };
}
