# Changelog

## 2.1.0 (unreleased)

Released together with `@camelai/camelrun` 2.1.0 (the publish workflow keeps the two at one version).

- Added `CamelRunV3` at `@camelai/run/v3` for agents, sessions, runs, calls, events and history. The default import path stays on v2.

- `client.media.transcribe` types the returned model, ID, duration and nullable language.
  `client.media.speech` reads the media ID and cost from the audio response headers.
  `client.media.generateImage` accepts reference images and background settings and types the returned file size.

- `RunOptions.admission` (`"reject"`, the default, or `"queue"`): over the account's busy-agents limit, `"queue"` gets a
  `202` and a `queued` run (with `queuePosition`) instead of a `429`. `camelrun task start` uses it.

- `agent.stream()` no longer resolves `result` while the run is still active when the event stream closes cleanly
  (a deploy or an evicted Durable Object ends it). It reads the run and, while it is `queued` or `running`, reconnects
  from the last delivered event (`after=<seq>`) with backoff, skipping events it already yielded. `result` resolves
  when the run finishes or needs input. If you abort with `signal`, it still resolves with the run as it is then
  (#1449).
- A tool's `deferred` flag is sent: `toWireToolDefinition` (and `agents.upsert`) dropped it, so the server never
  saw it.
- `agents.upsert(key, config, { createOnly: true })` and `definitions.upsert(slug, config, { createOnly: true })`
  send `If-None-Match: *`: the call only creates, and fails with a `412` `CamelRunError` (`agent_exists`,
  `definition_exists`) when the key or slug is taken, changing nothing.
  A server from before this option (an older self-hosted deploy) ignores the header and upserts.
- `webhooks.update(id, { url?, events?, enabled? })` changes or pauses a webhook (`enabled: false`), and
  `webhooks.test(id)` sends it one signed `webhook.test` event and returns `{ delivery }`. New types
  `WebhookUpdateInput` and `WebhookTestResult`.

## 2.0.0

The v2 SDK: a new client for the camelRun v2 API (`/v2`), replacing the v1 client that was 0.x.

- `CamelRun`: `agents` (upsert by key, run, stream, history, events, inputs, fork, schedules), `runs`, `decisions`,
  `models`, `tokens`, `webhooks`, `definitions`, `skills`, `repos`, `providers`, `billing`, `channels`, `media`,
  `images`. Local tools (`defineTool`) run in your process over the agent's WebSocket.
- `verifyWebhook` (and `client.webhooks.verify`) checks `X-CamelRun-Signature`.
- `apiKey` defaults to `CAMELRUN_API_KEY`, and `baseUrl` to `CAMELRUN_URL`, else `https://run.camelai.com`. A missing
  key throws `missing_api_key`.
- ESM and CommonJS builds with types. No dependencies. Node 22+.

Breaking: nothing from 0.x carries over (`Agents`, `tool`, `schema`, `@camelai/run/server`, `/chat`, `/watch` and the
other subpaths are gone). 0.x only worked against the v1 API, which was retired on 2026-11-21 and answers `410`.
Install it as `@camelai/run@legacy-v1` if you need the old code.

## 0.23.1 and earlier

The v1 client, built from `clients/` and `sdk/` (removed from the repository with 2.0.0). See the git history.
