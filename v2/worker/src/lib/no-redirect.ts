/**
 * Fetch with redirect mode "error", on Node and on Workers alike.
 *
 * Workers' fetch throws on redirect mode "error" (it takes only "follow" and "manual"); Node accepts it. So every
 * caller that must not follow a redirect asks with "manual" here, and a redirect is refused with a
 * `TypeError("fetch failed")` whose cause says why, with the redirect's body discarded.
 */
export type Fetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

export class UnexpectedRedirect extends Error {
  readonly status: number | null;

  constructor(status: number) {
    super(`unexpected redirect (HTTP ${status})`);
    this.status = status || null; // Opaque redirects hide the HTTP status.
  }
}

export function fetchManual(fetcher: Fetcher, input: string | URL | Request, init: RequestInit): Promise<Response> {
  return fetcher(input, { ...init, redirect: "manual" });
}

export async function discardRedirectBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => {});
}

function refused(message: string): TypeError {
  return new TypeError("fetch failed", { cause: new Error(message) });
}

export async function fetchWithoutRedirects(fetcher: Fetcher, input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const response = await fetchManual(fetcher, input, init);
  if ((response.type as string) !== "opaqueredirect" && !REDIRECT_STATUSES.has(response.status)) return response;
  await discardRedirectBody(response);
  throw new TypeError("fetch failed", { cause: new UnexpectedRedirect(response.status) });
}

/**
 * Fetches `rawUrl` while manually following up to `maxRedirects` hops and validating the initial
 * URL and every redirect target via `validateUrl` before sending each request.
 */
export async function fetchWithValidatedRedirects(
  fetcher: Fetcher,
  rawUrl: string,
  validateUrl: (url: string) => URL,
  init: RequestInit = {},
  maxRedirects = 5,
): Promise<{ response: Response; finalUrl: string }> {
  let currentUrl = validateUrl(rawUrl).toString();
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const response = await fetchManual(fetcher, currentUrl, init);
    if ((response.type as string) === "opaqueredirect") {
      await discardRedirectBody(response);
      throw refused("blocked opaque redirect");
    }
    if (!REDIRECT_STATUSES.has(response.status)) {
      return { response, finalUrl: currentUrl };
    }
    const location = response.headers.get("location");
    await discardRedirectBody(response);
    if (!location) {
      throw refused(`redirect (HTTP ${response.status}) missing Location header`);
    }
    if (hop === maxRedirects) {
      throw refused(`exceeded maximum of ${maxRedirects} redirects`);
    }
    let resolved: string;
    try {
      resolved = new URL(location, currentUrl).toString();
    } catch {
      throw refused("invalid redirect Location header");
    }
    currentUrl = validateUrl(resolved).toString();
  }
  throw refused(`exceeded maximum of ${maxRedirects} redirects`);
}
