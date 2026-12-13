import { assertSafeBrowserUrl } from "../browser.ts";
import { EGRESS_DEADLINES } from "../lib/egress.ts";
import type { Fetcher } from "../lib/no-redirect.ts";
import { fetchChecked, FetchError, withTimeout } from "../lib/reliable.ts";

const endpoints = {
  context: "https://api.context.dev/v1/web/scrape",
  firecrawl: "https://api.firecrawl.dev/v2/scrape",
};
type Provider = keyof typeof endpoints;
export type ScrapeCredential = (provider: Provider, rejected?: string) => Promise<{ token: string; oauth: boolean } | null>;

interface Page {
  url?: string;
  metadata?: { statusCode?: number; url?: string; sourceURL?: string };
}
interface ScrapeResponse extends Page {
  success?: boolean;
  error?: unknown;
  markdown?: { success?: boolean; data?: string };
  data?: Page & { markdown?: string };
}

/** Both providers bill the caller directly. Never return an upstream diagnostic to the model. */
export async function scrapePage(url: string, credential: ScrapeCredential, request: Fetcher, outer: AbortSignal) {
  for (const provider of ["context", "firecrawl"] as const) {
    try {
      // Credential lookup, refresh and the retry share one third of the tool deadline.
      const signal = AbortSignal.any([outer, AbortSignal.timeout(EGRESS_DEADLINES.webFetchMs / 3)]);
      const lookup = (rejected?: string) => withTimeout(() => credential(provider, rejected),
        EGRESS_DEADLINES.webFetchMs / 3, provider, { signal });
      const auth = await lookup();
      if (!auth) continue;
      const context = provider === "context";
      const scrape = (token: string) => fetchChecked(endpoints[provider], {
        fetch: request, label: provider, timeoutMs: EGRESS_DEADLINES.webFetchMs / 3,
        maxBytes: EGRESS_DEADLINES.webFetchMaxBytes, errorBodyBytes: 0,
        init: {
          method: "POST", redirect: "manual", signal,
          headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
          body: JSON.stringify({ url, formats: context ? { markdown: true } : ["markdown"] }),
        },
      });
      const response = await scrape(auth.token).catch(async error => {
        if (!auth.oauth || !(error instanceof FetchError) || error.status !== 401 || signal.aborted) throw error;
        const refreshed = await lookup(auth.token);
        if (!refreshed) throw error;
        return scrape(refreshed.token);
      });
      const result = response.json<ScrapeResponse>();
      const page = context ? result : result.data;
      const status = page?.metadata?.statusCode ?? 200;
      if (context && result.markdown?.success === false) continue;
      const body = context ? result.markdown?.data : result.data?.markdown;
      if (result.error || result.success === false || !Number.isInteger(status) || status < 200 || status >= 400 ||
          typeof body !== "string" || !body.trim()) continue;
      const finalUrl = assertSafeBrowserUrl(page?.url ?? page?.metadata?.url ?? page?.metadata?.sourceURL ?? url);
      return { url: finalUrl.href, status, contentType: "text/markdown", body };
    } catch {
      outer.throwIfAborted();
    }
  }
  return null;
}
