import type { Context, Next } from "hono";

/**
 * Hono 5 hands a value thrown from a handler that is not an `Error` (a string, a plain object) to `onError`, wrapped
 * in `new Error(typeof value === "string" ? value : undefined, { cause: value })`. Hono 4 let such a value propagate
 * out of `app.fetch()`. Rethrowing it from `onError` keeps the Hono 4 behaviour: the caller of `app.fetch()` (or the
 * Workers runtime) sees the original value.
 */
export function rethrowNonErrorThrow(err: Error): void {
  if (err.constructor !== Error || !("cause" in err) || err.cause instanceof Error) return;
  const cause: unknown = err.cause;
  if (err.message === (typeof cause === "string" ? cause : "")) throw cause;
}

/** Hono's default `onError` (500 "Internal Server Error", logged), with Hono 4's handling of non-Error throws. */
export function defaultOnError(err: Error, c: Context): Response {
  rethrowNonErrorThrow(err);
  console.error(err);
  return c.text("Internal Server Error", 500);
}

/**
 * `await next()` that leaves `c.req.routeIndex` on the deepest route the request reached, as Hono 4 did, so
 * `routePath(c)` after it names the route that handled the request. Hono 5 sets `routeIndex` back to the calling
 * middleware's own index when `next()` returns, where `routePath(c)` gives the middleware's pattern (`/*`).
 */
export async function nextKeepingRouteIndex(c: Context, next: Next): Promise<void> {
  const req = c.req;
  let current = req.routeIndex;
  let deepest = current;
  Object.defineProperty(req, "routeIndex", {
    configurable: true,
    enumerable: true,
    get: () => current,
    set: (value: number) => {
      current = value;
      if (value > deepest) deepest = value;
    },
  });
  try {
    await next();
  } finally {
    Object.defineProperty(req, "routeIndex", { configurable: true, enumerable: true, writable: true, value: deepest });
  }
}
