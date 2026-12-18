# Changelog

## 2.1.0 (unreleased)

- Opt in to v3 with `camelai_run.v3.CamelRun` or `AsyncCamelRun`. Both expose all 72 REST
  operations, including inline session creation, runs, calls, JSON events and history.
  Existing imports still use v2.

- `agents.upsert(key, ..., create_only=True)` sends `If-None-Match: *`: it only creates, and raises a `412`
  `CamelRunError` (`agent_exists`) when the key is taken, changing nothing.
  A server from before this option (an older self-hosted deploy) ignores the header and upserts.
- `webhooks.update(webhook_id, url=, events=, enabled=)` changes or pauses a webhook (`enabled=False`), and
  `webhooks.test(webhook_id)` sends it one signed `webhook.test` event and returns `{"delivery": ...}`.
  `WebhookEndpoint` gains `lastDelivery`, `lastSuccessAt` and `consecutiveFailures`; new `WebhookDelivery` and
  `WebhookTestResult`.

## 2.0.0

A new client for camelRun's v2 API. It shares only the package name with 0.x.

- `CamelRun` (sync, httpx) and `AsyncCamelRun` (async) speaking `/v2` only. The API key comes from
  `api_key=` or `CAMELRUN_API_KEY`; without one the constructor raises `CamelRunError(code="missing_api_key")`.
- Keyed agents: `agents.upsert/get/list/delete`, and on the handle `run` (waits and polls until the run
  settles), `submit`, `stream` (server-sent events of one run, ending at its terminal event, with the final
  `RunRecord` as `.result`), `get_run`, `events`, `history`, `abort`, `answer_input`, `fork`, `delete`.
  `run`, `submit` and `stream` take `browser_credentials=` (a run's short-lived browser-session credentials).
- `runs.create` (stateless runs), `decisions.decide`, `models.list`, `tokens.*`, `webhooks.*`, `me()`.
- `verify_webhook` (also `client.webhooks.verify`) checks `X-CamelRun-Signature` (`t=...,v1=...`,
  HMAC-SHA256), rejects stale timestamps and returns the parsed envelope.
- Typed results (`TypedDict`s) and `py.typed`.

### Breaking

- 0.x (last release 0.18.1) was the client for the retired v1 API and works only against `/v1`.
  Nothing from 0.x carries over; see the README for the new API.
