### New opt-in webhook event: usage.tool_recorded

A new webhook event type, `usage.tool_recorded`, reports each answered `web_search` call (`kind: "search"`) and each
browser tool call (`kind: "browser"`), so an app that bills its own users can pass those costs on. It is opt-in: only an
endpoint whose `events` names `usage.tool_recorded` gets it. Endpoints on `usage.recorded` or on every event (`*`,
the default) get nothing new, and `usage.recorded` is unchanged.

- **Search**: `provider` (the one that answered), `fallbackFrom` (`[{provider, code}]`) when a listed fallback answered,
  `searches: 1`, `billingMode` (`platform`, or `byok` on the tenant's own search key, at `costUsd: 0`), `costUsd`.
- **Browser**: `provider` (`cloudflare` or `cdp`), `engine`, `browserMs` (`null` when Browser Run did not report it),
  `billingMode` (`byok` for the tenant's own CDP browser, at $0), `costUsd`. An interactive browser session
  (`browser_open` ... `browser_close`) is one browser event for its time when it is closed in the run that opened it,
  with `callId: "session:<id>"`; a session closed later (another run, idle timeout, ephemeral at run end) has no event.
- Both carry the run's `agentId`, `runId`, `actor`, `context` (and `keyScope` when the run has one), `callId`, and
  `cost: {usd, source: "catalog"}` equal to `costUsd`. Like model responses' `usage.recorded`, they come for runs with
  an `actor`, through the agent's signed outbox.
- The event `id` is stable per call, so a retried delivery is the same event. Count each `id` once.
- Retries: 5xx, 429 and transport failures are retried without a cap; any other 4xx is final and not retried. See
  `v2/docs/API_V2.md`.
