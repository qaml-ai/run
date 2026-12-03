import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ProviderError } from "../effect/errors.ts";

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

export class RedirectFetchError extends Schema.TaggedError<RedirectFetchError>()("RedirectFetchError", {
  cause: Schema.Unknown,
}) {}

export const fetchManual = Effect.fn("Redirect.fetchManual")(function*(
  fetcher: Fetcher, input: string | URL | Request, init: RequestInit,
) {
  return yield* Effect.tryPromise({
    try: () => fetcher(input, { ...init, redirect: "manual" }),
    catch: (cause) => new RedirectFetchError({ cause }),
  });
});

export function discardRedirectBody(response: Response) {
  return Effect.promise(async () => { await response.body?.cancel().catch(() => {}); });
}

export const hasRedirectLocation = Schema.is(Schema.NonEmptyString);

const fetchWithoutRedirectsEffect = Effect.fn("Redirect.refuse")(function*(
  fetcher: Fetcher, input: string | URL | Request, init: RequestInit,
): Effect.fn.Return<Response, RedirectFetchError | TypeError> {
  const response = yield* fetchManual(fetcher, input, init);
  if ((response.type as string) !== "opaqueredirect" && !REDIRECT_STATUSES.has(response.status)) return response;
  yield* discardRedirectBody(response);
  return yield* Effect.fail(new TypeError("fetch failed", { cause: new UnexpectedRedirect(response.status) }));
});

export function fetchWithoutRedirects(fetcher: Fetcher, input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  return Effect.runPromise(fetchWithoutRedirectsEffect(fetcher, input, init).pipe(
    Effect.mapError((error) => error instanceof RedirectFetchError ? error.cause : error),
  ));
}

const validate = (validateUrl: (url: string) => URL, url: string) =>
  Effect.try({
    try: () => validateUrl(url).toString(),
    catch: (cause) => new RedirectFetchError({ cause }),
  });

const refused = (message: string) => new ProviderError({ code: "redirect_refused", message });

const fetchValidated = Effect.fn("Redirect.followValidated")(function*(
  fetcher: Fetcher, rawUrl: string, validateUrl: (url: string) => URL, init: RequestInit, maxRedirects: number,
) {
  let currentUrl = yield* validate(validateUrl, rawUrl);
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const response = yield* fetchManual(fetcher, currentUrl, init);
    if ((response.type as string) === "opaqueredirect") {
      yield* discardRedirectBody(response);
      return yield* refused("blocked opaque redirect");
    }
    if (!REDIRECT_STATUSES.has(response.status)) return { response, finalUrl: currentUrl };
    const location = response.headers.get("location");
    yield* discardRedirectBody(response);
    if (!hasRedirectLocation(location)) return yield* refused(`redirect (HTTP ${response.status}) missing Location header`);
    if (hop === maxRedirects) return yield* refused(`exceeded maximum of ${maxRedirects} redirects`);
    const resolved = yield* Effect.try({
      try: () => new URL(location, currentUrl).toString(),
      catch: () => refused("invalid redirect Location header"),
    });
    currentUrl = yield* validate(validateUrl, resolved);
  }
  return yield* refused(`exceeded maximum of ${maxRedirects} redirects`);
});

/**
 * Fetches `rawUrl` while manually following up to `maxRedirects` hops and validating the initial
 * URL and every redirect target via `validateUrl` before sending each request.
 */
export function fetchWithValidatedRedirects(
  fetcher: Fetcher,
  rawUrl: string,
  validateUrl: (url: string) => URL,
  init: RequestInit = {},
  maxRedirects = 5,
): Promise<{ response: Response; finalUrl: string }> {
  return Effect.runPromise(fetchValidated(fetcher, rawUrl, validateUrl, init, maxRedirects).pipe(
    Effect.mapError((error) => error._tag === "RedirectFetchError"
      ? error.cause
      : new TypeError("fetch failed", { cause: new Error(error.message) })),
  ));
}
