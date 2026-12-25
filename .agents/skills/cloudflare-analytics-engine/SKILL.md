---
name: cloudflare-analytics-engine
description: Run ad-hoc product, reliability, cost, and latency SQL queries across CamelRun v2, camel-bots, and camelAI using Cloudflare Workers Analytics Engine.
---

# Cloudflare Analytics Engine

## When to use Workers Analytics Engine vs PlanetScale Postgres vs /ops/mcp

| Question | Use |
| --- | --- |
| Ad-hoc event/product/error/latency/cost queries across CamelRun v2, camel-bots, and camelAI | **Default to WAE** and this skill: time-bounded, sampling-aware event analytics. |
| Current mutable relational state or joins in camel-bots (owners, bots, accounts, credits) | Use the `planetscale-postgres` skill for read-only inspection of the relational database. |
| An existing camel-bots metric or inspection exposed by an operational tool | Use the read-only tools at [`/ops/mcp`](https://bots.camelai.com/ops/mcp); access requires OAuth and membership in `OPS_MCP_USERS`. |

**CamelRun v2 uses SQLite-backed Cloudflare Durable Objects for state and WAE for event analytics, not Postgres.** The older `camelrun-proto` Postgres database is a separate prototype, not the v2 runtime database.

## Golden safety and SQL rules

1. **Read-only analytics.** Prefer the bundled `scripts/query.mjs` helper. It accepts one `SELECT`, `WITH`, or `SHOW` statement and rejects mutating SQL before authentication. WAE stores append-only analytics: no `UPDATE`, `DELETE`, or other writes, and no cross-dataset `JOIN` or `UNION`. Acceptance by the helper does not guarantee that WAE supports a SQL feature; use its documented SQL subset, not arbitrary ClickHouse syntax.
2. **Always bound data queries by time and output.** Use `timestamp >= NOW() - INTERVAL '24' HOUR` or `INTERVAL '7' DAY`, with the number **quoted separately from the unit**. Keep lookbacks within 90 days (Cloudflare documents three months of retention). Add SQL `LIMIT`; helper `--limit` only truncates displayed rows and does not reduce server work. `SHOW TABLES` needs no time filter.
3. **Weight sampled aggregates.** Use `SUM(_sample_interval)` instead of `COUNT()` for event totals; use `SUM(_sample_interval * double6)` for CamelRun spend. A weighted average is `SUM(_sample_interval * value) / SUM(_sample_interval)`. Percentiles use `quantileExactWeighted(0.95)(value, _sample_interval)`. These compensate for sampling, not missing telemetry. Do not multiply distinct counts by sampling intervals: `COUNT(DISTINCT ...)` counts observed identities and may undercount when sampled.
4. **Never print tokens or unredacted PII.** Prefer aggregates and operational IDs; avoid user IDs, names, raw messages, payloads, and stacks. Even sanitized/clipped error summaries can contain sensitive text. The helper masks tokens, bearer strings, PostgreSQL URLs, and emails in output/errors as defense in depth; inspect and minimize selected data before sharing it.

This helper targets the account-scoped [WAE SQL API](https://developers.cloudflare.com/analytics/analytics-engine/sql-api/), not Cloudflare's separate Analytics SQL API. WAE returns `{ meta, data, rows }` JSON by default when no `FORMAT` is specified. Leave SQL `FORMAT` out (or use `FORMAT JSON`); select local presentation with `--format table|json|tsv`. See the [WAE statements reference](https://developers.cloudflare.com/analytics/analytics-engine/sql-reference/statements/), [aggregate functions](https://developers.cloudflare.com/analytics/analytics-engine/sql-reference/aggregate-functions/), and [retention limit](https://developers.cloudflare.com/analytics/analytics-engine/limits/).

## Authenticate

Run examples from the repository root. Node 22+ built-ins only; no `npm install`. The default account is `85bbd288051330fb51ee1c86031a299b`. Override with `--account`, then `CLOUDFLARE_ACCOUNT_ID` or `CF_ANALYTICS_ACCOUNT_ID` in that precedence order. Check the selected account before querying.

### 1. Environment token

Load `CLOUDFLARE_API_TOKEN` or `CF_ANALYTICS_API_TOKEN` through your normal secret manager. Use a token scoped to the intended account with **Account Analytics: Read** permission; this read-only permission is appropriate for teammates doing analytics. Never put token values in commands, source files, or reports. The helper reads the environment without printing the value.

```bash
node .agents/skills/cloudflare-analytics-engine/scripts/query.mjs --via env --tables
```

### 2. AWS Secrets Manager fallback

With the AWS CLI and existing credentials authorized to read the secret:

```bash
node .agents/skills/cloudflare-analytics-engine/scripts/query.mjs --via aws --tables
node .agents/skills/cloudflare-analytics-engine/scripts/query.mjs --via aws --secret team/analytics-read-token --region us-west-2 --tables
```

The default secret is `camel-bots/CF_ANALYTICS_API_TOKEN` in `us-west-2`. The helper captures its value internally; do not run commands that print `SecretString`. Default `--via auto` checks `CLOUDFLARE_API_TOKEN`, then `CF_ANALYTICS_API_TOKEN`, then AWS. Explicit `--via aws` selects AWS even when an environment token exists; `--via env` never invokes AWS. A failed query does not trigger an authentication-backend retry.

### Granting teammate access

One Cloudflare API token with **Account Analytics: Read**, scoped to account `85bbd288051330fb51ee1c86031a299b`, covers the WAE datasets for **all three products: CamelRun v2, camel-bots, and camelAI**. Grant only that read permission and share the token through the team's secret manager. The teammate loads it as `CLOUDFLARE_API_TOKEN` or `CF_ANALYTICS_API_TOKEN`, then runs:

```bash
node .agents/skills/cloudflare-analytics-engine/scripts/query.mjs --via env --tables
```

This path needs no PlanetScale login or AWS access. Never paste the token into this skill, shell arguments, or shared output.

## Query workflow

```bash
node .agents/skills/cloudflare-analytics-engine/scripts/query.mjs --tables
node .agents/skills/cloudflare-analytics-engine/scripts/query.mjs --file query.sql --format json
node .agents/skills/cloudflare-analytics-engine/scripts/query.mjs --sql "SELECT SUM(_sample_interval) AS events FROM camelrun_runs_prod WHERE timestamp >= NOW() - INTERVAL '24' HOUR LIMIT 1"
```

SQL can also arrive on stdin, as in the recipes below. `--sql`, `--file`, and `--tables` are alternative inputs. `--limit` defaults to 100 and accepts 1–1000; excess displayed rows are omitted with a warning on stderr, and JSON `rows` reports the displayed count. `--timeout` defaults to 20000 ms and accepts 1–60000. `--format` defaults to `table`; `json` and `tsv` support downstream analysis. `--help` lists every flag. Keep identifiers in reports pseudonymous and state the time range, filters, sampling caveats, and units.

## Dataset directory and schemas

Dataset inventory and the CamelRun/camel-bots/live app-usage layouts below were supplied as live-verified on **2026-11-28**. The helper does not verify deployments or telemetry coverage. All WAE datasets expose `timestamp` (ingestion/event-write time), `_sample_interval`, `index1`, `blob1`–`blob20`, and `double1`–`double20`; unused fields do not acquire meanings from another dataset.

| Dataset | Purpose / sampling index |
| --- | --- |
| `camelrun_runs_prod` | CamelRun v2 production; `index1 = tenantId` |
| `camel_bots_events` | Production bot execution events (~1M/day at the supplied snapshot); `index1 = bot` |
| `chiridion_app_usage_prod`, `chiridion_app_usage_staging` | camelAI dynamic app usage and quota trips; `index1 = app slug` |
| `chiridion_observability_prod`, `chiridion_errors_prod` | camelAI operational events and errors; index follows event sampling key |
| `camel_stream_inference`, `camelrun_pilot` | Other known datasets; inspect their emitter/schema before assuming column meanings |

### CamelRun v2: `camelrun_runs_prod`

| Columns | Meaning |
| --- | --- |
| `index1`, `blob2` | `tenantId` |
| `blob1` | Event: `run_completed`, `run_failed`, `run_cancelled`, `model_stream_error`, `poisoned_image_quarantined`, `agent_created`, `vm_boot`, `canary_check` and others (`v2/worker/src/analytics.ts`) |
| `blob3`, `blob4`, `blob5` | `agentId`, `runId`, `status` |
| `blob6`, `blob7`, `blob8` | `model`, `errorCode`, sanitized `errorSummary` |
| `blob9`, `blob10` | `definitionSlug`, `billingMode` (`byok` or `platform`) |
| `double1` | `durationMs` |
| `double2`, `double3` | `inputTokens`, `outputTokens` |
| `double4`, `double5` | `cacheReadTokens`, `cacheWriteTokens` |
| `double6`, `double7` | `costUsd`, `vmMs` |
| `double8`, `double9`, `double10` | `toolCallCount`, `filesChangedCount`, `imageCount` |
| `double11` | `agentMs` |
| `double12`..`double15` (run events from 2026-12-04) | `vmBootMs`, `environmentWaitMs`, `firstToolMs`, `firstTokenMs` (ms from run start; `-1` = never reached) |
| `blob11`..`blob14` | Stripe webhook points only (event ID, type, PaymentIntent ID, refund/dispute ID); empty on run events |
| `blob15` (run events from 2026-12-04) | Boot source of the run's first command: `image`, `snapshot`, `warm`, `unknown`, `none` (no command) |
| `blob16` (run events from 2026-12-04) | Sandbox size: instance type that ran most of the run's VM time (`standard-2`...); empty without a VM |

Other events reuse `double12`..`double20` for their own phases: `vm_boot` (one per fresh VM boot; `blob5` status
`cold`/`limited`/`environment`/`failed`, `blob6` what it started from, `image` or `environment`; `double1` total ms;
`double12`.. the phases in `lineage-do.ts` `VM_BOOT_PHASES`), `run_report_flush` (`double12` item count), and
`canary_check` with `blob3 = 'canary:first_command'` (`double12` create to first command, `double13` firstToolMs,
`double14` vmBootMs, `double15` firstTokenMs, `blob15`/`blob16` as on runs).

Vendor facade requests (from 2026-12-05): `compat_request`, one per request to `/anthropic` or `/openai/v1`:
`blob3` vendor (`anthropic`/`openai`), `blob4` method, `blob5` HTTP status (text; `double12` the same number),
`blob6` route template (`/v1/sessions/:id/events`; `unmatched:/v1/foo/:id` when no route matched, ids replaced),
`blob7` error code on 4xx/5xx (`not_supported`, `route_not_found`, a camelRun code, else the vendor's code or type),
`blob8` the not-supported reason with ids, numbers and quoted values removed, `double1` ms to response headers,
`index1`/`blob2` the verified tenant (`""` without one). `compat_import_gap`: one per kind a Managed Agents import dry
run found not ready, `blob6` `item:<kind>`/`tool:<kind>`/`model:<name>`, `blob5` `needs_action`/`dropped`,
`double12` count. Never bodies or raw paths. Details: `v2/docs/MONITORING.md#vendor-facade-requests`.

For `onboarding_event` (Get started) and `first_api_key_run` (an account's first run with its own API key or an agent
token), see the column tables and queries in `v2/docs/MONITORING.md#get-started-onboarding`.

Speed columns: AgentDOs pick up new code up to 24 h after a deploy, so select `blob15 != ''` to read only rows that
have them, and filter `double14 >= 0` / `double15 >= 0` for runs that reached a tool or a token. The ops `speed`
report (`v2/worker/src/speed.ts`, `v2/docs/MONITORING.md#speed`) runs these as p50/p90/p99 over 1 h, 24 h and 7 d.

For run counts, cost, tokens, and latency, select terminal run events only. A `model_stream_error` is a diagnostic event and may be followed by a successful run; counting every event as a run inflates totals. Cost telemetry is not a billing ledger, and `byok` cost should be reported separately from `platform` cost.

### camel-bots: `camel_bots_events`

| Columns | Meaning |
| --- | --- |
| `index1`, `blob1` | Bot ID |
| `blob2` | Kind: `message`, `command`, `schedule`, `agent`, `interaction`, etc. |
| `blob3`, `blob4` | `usage`, `reason` |
| `blob5`, `blob6`, `blob7` | `user_id`, `channel`, `guild` (avoid selecting without need) |
| `blob8`, `blob9` | `error_kind`, clipped `error` |
| `blob10`, `blob11`, `blob12` | `node`, `name`, `event_id` |
| `double1` | `ok`: 1 or 0 |
| `double2`, `double3` | `wall_ms`, `cpu_ms` (`-1` when absent) |
| `double4`, `double5` | `acted`, `worked`: 1, 0, or -1 |
| `double6`, `double7` | `version`, `at_ms` |

Exclude `cpu_ms = -1` from CPU latency calculations; it is missing data, not negative elapsed time. Event failures and failed agent turns are different denominators: use `blob2 = 'agent'` when the question specifically concerns agent events.

### camelAI: `chiridion_*`

The **supplied live app-usage layout** applies to `chiridion_app_usage_prod` and `chiridion_app_usage_staging`:

| Column | Meaning |
| --- | --- |
| `index1` | App slug |
| `blob2` | Event kind, including `quota_trip` |
| `double5` | DB bytes |
| Other slots | Unspecified in the supplied live snapshot |

**Schema drift check:** this checkout's app-usage emitter uses a different layout: `blob1 = orgId`, `blob2 = className`, `blob3 = eventKind`, `blob4 = quotaTier`; `double1 = rowsRead`, `double2 = rowsWritten`, `double3 = durationMs`, `double4 = dbSizeBytes`, `double5 = subrequests`, `double6 = quotaTripped`. Do not silently mix these layouts. Inspect recent rows in the target environment before using the live-layout quota recipe, then use `blob3`/`double4` instead if the deployed rows follow the checkout layout. Keep this verification limited to operational IDs and metric slots:

```bash
node .agents/skills/cloudflare-analytics-engine/scripts/query.mjs <<'SQL'
SELECT timestamp, index1 AS app_slug, blob1, blob2, blob3, blob4,
       double1, double2, double3, double4, double5, double6
FROM chiridion_app_usage_prod
WHERE timestamp >= NOW() - INTERVAL '24' HOUR
ORDER BY timestamp DESC
LIMIT 10
SQL
```

The following observability/error mappings match the shared camelAI emitter. Verify environment bindings before substituting a staging dataset.

| Dataset | Columns | Meaning |
| --- | --- | --- |
| `chiridion_observability_prod` | `blob1`–`blob5` | event, severity, component, operation, status |
| same | `blob6`–`blob8` | route, method, path |
| same | `blob9`–`blob13` | threadId, workspaceId, orgId, userId, requestId |
| same | `blob14`–`blob18` | provider, model, errorName, errorMessage, errorStack |
| same | `double1`–`double5` | timestamp_ms, duration_ms, status_code, count, size |
| same | `double6` onward | Event-specific extra counts; inspect the event's definition |
| same | `index1` | Explicit sample key, else threadId/workspaceId/component |
| `chiridion_errors_prod` | `blob1`–`blob6` | event, component, operation, status, errorName, errorMessage |
| same | `blob7`–`blob14` | threadId, workspaceId, orgId, userId, requestId, route, path, errorStack |
| same | `double1`–`double5` | timestamp_ms, duration_ms, status_code, count, size |
| same | `index1` | Explicit sample key, else threadId/component |

A mirrored error can appear in both observability and errors datasets; do not add them as independent incident counts. Query each separately: WAE does not join datasets.

## Ready-to-run product queries

These examples use UTC day boundaries and weighted event estimates. The rolling seven-day window includes partial first/current days. Each block is one independent query.

The six Get started and conversion queries count observed tenants once per group. Only event totals use `sum(_sample_interval)`.
Check `max_sample_interval` in every result. Above 1, sampling can hide a sign-up, step or outcome.
Even a value of 1 cannot rule out tenants whose points were all dropped.
Analytics Engine accepts only one subquery level. Keep tenant aggregates in the inner query and
compute cohort eligibility and the number of distinct run days in the outer query.

### Get started v2 funnel (30d)

Count tenants whose first dated v2 event in the window was within seven days of sign-up. Milestones can
arrive from other console pages. Drops use the preceding progress level. A skip can overlap any stage.

```bash
node .agents/skills/cloudflare-analytics-engine/scripts/query.mjs <<'SQL'
SELECT count() AS tenants, countIf(viewed = 1) AS viewed,
  countIf(reached >= 1) AS chose_path, countIf(reached >= 2) AS agent_arrived,
  countIf(reached >= 3) AS first_job, countIf(did_skip = 1) AS skipped,
  if(count() > 0, 100.0 * countIf(reached < 1) / count(), 0.0) AS drop_before_path_pct,
  if(countIf(reached >= 1) > 0, 100.0 * countIf(reached = 1) / countIf(reached >= 1), 0.0) AS drop_before_agent_pct,
  if(countIf(reached >= 2) > 0, 100.0 * countIf(reached = 2) / countIf(reached >= 2), 0.0) AS drop_before_job_pct,
  max(w) AS max_sample_interval
FROM (
  SELECT index1, max(_sample_interval) AS w, max(double14) AS reached,
    max(if(blob5 = 'view' AND blob6 = 'get_started', 1, 0)) AS viewed,
    max(if(blob5 = 'action' AND blob6 = 'skip', 1, 0)) AS did_skip,
    min(if(double1 >= 0, double1, 604800000.0)) AS first_ms
  FROM camelrun_runs_prod
  WHERE timestamp >= NOW() - INTERVAL '30' DAY
    AND blob1 = 'onboarding_event' AND blob9 = 'get_started_v2'
  GROUP BY index1
  HAVING first_ms < 604800000 AND reached >= 0
)
LIMIT 1
SQL
```

### Get started v2 screens and steps (30d)

Count each tenant once per screen, step or milestone and option. A tenant can open several steps.
The `step_done` IDs describe progress across paths, so they differ from the `step_open` IDs.

```bash
node .agents/skills/cloudflare-analytics-engine/scripts/query.mjs <<'SQL'
SELECT event_type, target_id, option_id, count() AS tenants, max(w) AS max_sample_interval
FROM (
  SELECT index1, blob5 AS event_type, blob6 AS target_id, blob7 AS option_id, max(_sample_interval) AS w
  FROM camelrun_runs_prod
  WHERE timestamp >= NOW() - INTERVAL '30' DAY
    AND blob1 = 'onboarding_event' AND blob9 = 'get_started_v2'
    AND blob5 IN ('view', 'step_open', 'step_done')
  GROUP BY index1, event_type, target_id, option_id
)
GROUP BY event_type, target_id, option_id ORDER BY event_type, tenants DESC LIMIT 100
SQL
```

### Get started v2 actions and choices (30d)

Count tenants and total events by option. Split suggestion picks by position. A `leave` can follow success.

```bash
node .agents/skills/cloudflare-analytics-engine/scripts/query.mjs <<'SQL'
SELECT event_type, target_id, option_id, position_id, count() AS tenants,
  sum(event_count) AS events, max(w) AS max_sample_interval
FROM (
  SELECT index1, blob5 AS event_type, blob6 AS target_id, blob7 AS option_id,
    if(blob6 = 'suggestion_picked', double12, 0.0) AS position_id,
    sum(_sample_interval) AS event_count, max(_sample_interval) AS w
  FROM camelrun_runs_prod
  WHERE timestamp >= NOW() - INTERVAL '30' DAY
    AND blob1 = 'onboarding_event' AND blob9 = 'get_started_v2'
    AND blob5 IN ('action', 'choice', 'text')
  GROUP BY index1, event_type, target_id, option_id, position_id
)
GROUP BY event_type, target_id, option_id, position_id ORDER BY tenants DESC, events DESC LIMIT 100
SQL
```

### Minutes from sign-up to Get started v2 milestones (30d)

Use the earliest observed completion per tenant and milestone across browsers. Each tenant has weight one.
A milestone first observed on load may include time away from the console.

```bash
node .agents/skills/cloudflare-analytics-engine/scripts/query.mjs <<'SQL'
SELECT milestone, count() AS tenants, quantileExactWeighted(0.5)(minutes, unit_weight) AS p50_minutes,
  quantileExactWeighted(0.9)(minutes, unit_weight) AS p90_minutes, max(w) AS max_sample_interval
FROM (
  SELECT index1, blob6 AS milestone, min(double1 / 60000) AS minutes,
    toUInt32(1) AS unit_weight, max(_sample_interval) AS w
  FROM camelrun_runs_prod
  WHERE timestamp >= NOW() - INTERVAL '30' DAY AND double1 >= 0
    AND blob1 = 'onboarding_event' AND blob9 = 'get_started_v2' AND blob5 = 'step_done'
    AND blob6 IN ('path_chosen', 'agent_arrived', 'first_job')
  GROUP BY index1, milestone
)
GROUP BY milestone ORDER BY milestone LIMIT 3
SQL
```

### Conversion by UTC sign-up day (30d)

Both conversion queries start with `account_signed_up` points in the last 30 days, regardless of flow or
console use. They use the first observed event of each kind for a new tenant. Times are UTC receipt times
to the second. Windows include sign-up and exclude the exact 24-hour or seven-day boundary. Each percentage
uses tenants old enough for the full window. Ignore the seven-day percentage when `tenants_7d` is zero.
The last eligible day can be partial. Token issuance includes refresh grants. MCP counts any `tools/call`
request, including unsuccessful calls. Helper runs (site reader, sentence writer and demo guide) count as
completed runs. The in-flow `first_job` milestone is the stricter v2 signal.

Seven elapsed days can touch eight UTC dates. Taking the UTC day number modulo eight (`bitAnd` with 7)
gives each of those dates a different slot. For each new tenant retain the earliest completion in each
slot and count only slots inside the window. Later dates cannot displace earlier completions. The sentinel
4102444800 is 2100-01-01 UTC. This assumes tenant activity starts at sign-up.

```bash
node .agents/skills/cloudflare-analytics-engine/scripts/query.mjs <<'SQL'
SELECT formatDateTime(toDateTime(signup_s), '%Y-%m-%d', 'Etc/UTC') AS cohort,
  count() AS tenants_24h,
  100.0 * countIf(ran_s >= signup_s AND ran_s < signup_s + 86400) / count() AS completed_24h_pct,
  100.0 * countIf(token_s >= signup_s AND token_s < signup_s + 86400) / count() AS oauth_24h_pct,
  100.0 * countIf(call_s >= signup_s AND call_s < signup_s + 86400) / count() AS mcp_call_24h_pct,
  countIf(signup_s + 604800 <= toUnixTimestamp(now())) AS tenants_7d,
  if(countIf(signup_s + 604800 <= toUnixTimestamp(now())) > 0,
    100.0 * countIf(signup_s + 604800 <= toUnixTimestamp(now()) AND (
      if(d0 >= signup_s AND d0 < signup_s + 604800, 1, 0) +
      if(d1 >= signup_s AND d1 < signup_s + 604800, 1, 0) +
      if(d2 >= signup_s AND d2 < signup_s + 604800, 1, 0) +
      if(d3 >= signup_s AND d3 < signup_s + 604800, 1, 0) +
      if(d4 >= signup_s AND d4 < signup_s + 604800, 1, 0) +
      if(d5 >= signup_s AND d5 < signup_s + 604800, 1, 0) +
      if(d6 >= signup_s AND d6 < signup_s + 604800, 1, 0) +
      if(d7 >= signup_s AND d7 < signup_s + 604800, 1, 0)
    ) >= 2) / countIf(signup_s + 604800 <= toUnixTimestamp(now())), 0.0) AS two_run_days_7d_pct,
  max(w) AS max_sample_interval
FROM (
  SELECT index1, max(_sample_interval) AS w,
    min(if(blob1 = 'account_signed_up', toUnixTimestamp(timestamp), 4102444800)) AS signup_s,
    min(if(blob1 = 'run_completed', toUnixTimestamp(timestamp), 4102444800)) AS ran_s,
    min(if(blob1 = 'oauth_token_issued', toUnixTimestamp(timestamp), 4102444800)) AS token_s,
    min(if(blob1 = 'mcp_request', toUnixTimestamp(timestamp), 4102444800)) AS call_s,
    min(if(blob1 = 'run_completed' AND bitAnd(intDiv(toUnixTimestamp(timestamp), 86400), 7) = 0, toUnixTimestamp(timestamp), 4102444800)) AS d0,
    min(if(blob1 = 'run_completed' AND bitAnd(intDiv(toUnixTimestamp(timestamp), 86400), 7) = 1, toUnixTimestamp(timestamp), 4102444800)) AS d1,
    min(if(blob1 = 'run_completed' AND bitAnd(intDiv(toUnixTimestamp(timestamp), 86400), 7) = 2, toUnixTimestamp(timestamp), 4102444800)) AS d2,
    min(if(blob1 = 'run_completed' AND bitAnd(intDiv(toUnixTimestamp(timestamp), 86400), 7) = 3, toUnixTimestamp(timestamp), 4102444800)) AS d3,
    min(if(blob1 = 'run_completed' AND bitAnd(intDiv(toUnixTimestamp(timestamp), 86400), 7) = 4, toUnixTimestamp(timestamp), 4102444800)) AS d4,
    min(if(blob1 = 'run_completed' AND bitAnd(intDiv(toUnixTimestamp(timestamp), 86400), 7) = 5, toUnixTimestamp(timestamp), 4102444800)) AS d5,
    min(if(blob1 = 'run_completed' AND bitAnd(intDiv(toUnixTimestamp(timestamp), 86400), 7) = 6, toUnixTimestamp(timestamp), 4102444800)) AS d6,
    min(if(blob1 = 'run_completed' AND bitAnd(intDiv(toUnixTimestamp(timestamp), 86400), 7) = 7, toUnixTimestamp(timestamp), 4102444800)) AS d7
  FROM camelrun_runs_prod
  WHERE timestamp >= NOW() - INTERVAL '30' DAY AND index1 != ''
    AND (blob1 IN ('account_signed_up', 'run_completed', 'oauth_token_issued')
      OR (blob1 = 'mcp_request' AND blob4 = 'tools/call'))
  GROUP BY index1
  HAVING signup_s + 86400 <= toUnixTimestamp(now())
)
GROUP BY cohort ORDER BY cohort LIMIT 32
SQL
```

### Conversion before and after a UTC sign-up cutoff (30d)

Replace the single example timestamp with the UTC rollout time. Sign-ups at the cutoff belong to `after`.
The same maturity and sampling caveats apply to both groups.

```bash
node .agents/skills/cloudflare-analytics-engine/scripts/query.mjs <<'SQL'
SELECT if(signup_s < toUnixTimestamp(toDateTime('2026-12-18 00:00:00', 'Etc/UTC')), 'before', 'after') AS cohort,
  count() AS tenants_24h,
  100.0 * countIf(ran_s >= signup_s AND ran_s < signup_s + 86400) / count() AS completed_24h_pct,
  100.0 * countIf(token_s >= signup_s AND token_s < signup_s + 86400) / count() AS oauth_24h_pct,
  100.0 * countIf(call_s >= signup_s AND call_s < signup_s + 86400) / count() AS mcp_call_24h_pct,
  countIf(signup_s + 604800 <= toUnixTimestamp(now())) AS tenants_7d,
  if(countIf(signup_s + 604800 <= toUnixTimestamp(now())) > 0,
    100.0 * countIf(signup_s + 604800 <= toUnixTimestamp(now()) AND (
      if(d0 >= signup_s AND d0 < signup_s + 604800, 1, 0) +
      if(d1 >= signup_s AND d1 < signup_s + 604800, 1, 0) +
      if(d2 >= signup_s AND d2 < signup_s + 604800, 1, 0) +
      if(d3 >= signup_s AND d3 < signup_s + 604800, 1, 0) +
      if(d4 >= signup_s AND d4 < signup_s + 604800, 1, 0) +
      if(d5 >= signup_s AND d5 < signup_s + 604800, 1, 0) +
      if(d6 >= signup_s AND d6 < signup_s + 604800, 1, 0) +
      if(d7 >= signup_s AND d7 < signup_s + 604800, 1, 0)
    ) >= 2) / countIf(signup_s + 604800 <= toUnixTimestamp(now())), 0.0) AS two_run_days_7d_pct,
  max(w) AS max_sample_interval
FROM (
  SELECT index1, max(_sample_interval) AS w,
    min(if(blob1 = 'account_signed_up', toUnixTimestamp(timestamp), 4102444800)) AS signup_s,
    min(if(blob1 = 'run_completed', toUnixTimestamp(timestamp), 4102444800)) AS ran_s,
    min(if(blob1 = 'oauth_token_issued', toUnixTimestamp(timestamp), 4102444800)) AS token_s,
    min(if(blob1 = 'mcp_request', toUnixTimestamp(timestamp), 4102444800)) AS call_s,
    min(if(blob1 = 'run_completed' AND bitAnd(intDiv(toUnixTimestamp(timestamp), 86400), 7) = 0, toUnixTimestamp(timestamp), 4102444800)) AS d0,
    min(if(blob1 = 'run_completed' AND bitAnd(intDiv(toUnixTimestamp(timestamp), 86400), 7) = 1, toUnixTimestamp(timestamp), 4102444800)) AS d1,
    min(if(blob1 = 'run_completed' AND bitAnd(intDiv(toUnixTimestamp(timestamp), 86400), 7) = 2, toUnixTimestamp(timestamp), 4102444800)) AS d2,
    min(if(blob1 = 'run_completed' AND bitAnd(intDiv(toUnixTimestamp(timestamp), 86400), 7) = 3, toUnixTimestamp(timestamp), 4102444800)) AS d3,
    min(if(blob1 = 'run_completed' AND bitAnd(intDiv(toUnixTimestamp(timestamp), 86400), 7) = 4, toUnixTimestamp(timestamp), 4102444800)) AS d4,
    min(if(blob1 = 'run_completed' AND bitAnd(intDiv(toUnixTimestamp(timestamp), 86400), 7) = 5, toUnixTimestamp(timestamp), 4102444800)) AS d5,
    min(if(blob1 = 'run_completed' AND bitAnd(intDiv(toUnixTimestamp(timestamp), 86400), 7) = 6, toUnixTimestamp(timestamp), 4102444800)) AS d6,
    min(if(blob1 = 'run_completed' AND bitAnd(intDiv(toUnixTimestamp(timestamp), 86400), 7) = 7, toUnixTimestamp(timestamp), 4102444800)) AS d7
  FROM camelrun_runs_prod
  WHERE timestamp >= NOW() - INTERVAL '30' DAY AND index1 != ''
    AND (blob1 IN ('account_signed_up', 'run_completed', 'oauth_token_issued')
      OR (blob1 = 'mcp_request' AND blob4 = 'tools/call'))
  GROUP BY index1
  HAVING signup_s + 86400 <= toUnixTimestamp(now())
)
GROUP BY cohort ORDER BY cohort LIMIT 32
SQL
```

### CamelRun runs and failure rate by model (24h)

Failures are `run_failed` divided by all terminal events, including cancellations. Change the denominator explicitly if a report excludes cancellations.

```bash
node .agents/skills/cloudflare-analytics-engine/scripts/query.mjs <<'SQL'
SELECT blob6 AS model,
       SUM(_sample_interval) AS runs,
       SUM(IF(blob1 = 'run_completed', _sample_interval, 0)) AS completed,
       SUM(IF(blob1 = 'run_failed', _sample_interval, 0)) AS failed,
       SUM(IF(blob1 = 'run_cancelled', _sample_interval, 0)) AS cancelled,
       100.0 * SUM(IF(blob1 = 'run_failed', _sample_interval, 0)) / SUM(_sample_interval) AS failure_pct
FROM camelrun_runs_prod
WHERE timestamp >= NOW() - INTERVAL '24' HOUR
  AND blob1 IN ('run_completed', 'run_failed', 'run_cancelled')
GROUP BY model
ORDER BY runs DESC
LIMIT 100
SQL
```

Status breakdown (same population):

```bash
node .agents/skills/cloudflare-analytics-engine/scripts/query.mjs <<'SQL'
SELECT blob6 AS model, blob5 AS status, SUM(_sample_interval) AS runs
FROM camelrun_runs_prod
WHERE timestamp >= NOW() - INTERVAL '24' HOUR
  AND blob1 IN ('run_completed', 'run_failed', 'run_cancelled')
GROUP BY model, status
ORDER BY runs DESC
LIMIT 100
SQL
```

### Top error codes and sanitized summaries (24h)

The event column separates terminal failures from model-stream diagnostic errors. Review redacted summaries before quoting them.

```bash
node .agents/skills/cloudflare-analytics-engine/scripts/query.mjs <<'SQL'
SELECT blob1 AS event, blob7 AS error_code, blob8 AS error_summary,
       SUM(_sample_interval) AS events
FROM camelrun_runs_prod
WHERE timestamp >= NOW() - INTERVAL '24' HOUR
  AND blob1 IN ('run_failed', 'model_stream_error')
GROUP BY event, error_code, error_summary
ORDER BY events DESC
LIMIT 30
SQL
```

### Top unsupported or 404 facade routes by tenant count (30d)

The demand signal for the vendor facades: what customers' SDKs call that camelRun does not serve. `404` also counts
routes that matched but named a missing object; add `AND blob7 NOT IN ('not_found_error', 'not_found')` to drop them.

```bash
node .agents/skills/cloudflare-analytics-engine/scripts/query.mjs <<'SQL'
SELECT blob3 AS vendor, blob4 AS method, blob6 AS route, blob7 AS code, blob8 AS reason,
       COUNT(DISTINCT index1) AS tenants, SUM(_sample_interval) AS requests
FROM camelrun_runs_prod
WHERE timestamp >= NOW() - INTERVAL '30' DAY
  AND blob1 = 'compat_request'
  AND (blob7 IN ('not_supported', 'route_not_found') OR blob5 = '404')
  AND index1 != ''
GROUP BY vendor, method, route, code, reason
ORDER BY tenants DESC, requests DESC
LIMIT 50
SQL
```

### Daily active agents and tenants (7d)

Here, active means observed in terminal run telemetry that day. These distinct counts are observed lower bounds under sampling, not weighted population estimates; `max_sample_interval > 1` highlights sampled rows.

```bash
node .agents/skills/cloudflare-analytics-engine/scripts/query.mjs <<'SQL'
SELECT toStartOfDay(timestamp) AS day,
       COUNT(DISTINCT blob3) AS observed_active_agents,
       COUNT(DISTINCT blob2) AS observed_active_tenants,
       MAX(_sample_interval) AS max_sample_interval
FROM camelrun_runs_prod
WHERE timestamp >= NOW() - INTERVAL '7' DAY
  AND blob1 IN ('run_completed', 'run_failed', 'run_cancelled')
  AND blob2 != '' AND blob3 != ''
GROUP BY day
ORDER BY day DESC
LIMIT 8
SQL
```

### Cost and token spend by tenant/model (24h)

Keep cache token categories separate; do not assume input tokens exclude cache reads/writes when calculating a combined total.

```bash
node .agents/skills/cloudflare-analytics-engine/scripts/query.mjs <<'SQL'
SELECT blob2 AS tenant_id, blob6 AS model, blob10 AS billing_mode,
       SUM(_sample_interval) AS runs,
       SUM(_sample_interval * double6) AS cost_usd,
       SUM(_sample_interval * double2) AS input_tokens,
       SUM(_sample_interval * double3) AS output_tokens,
       SUM(_sample_interval * double4) AS cache_read_tokens,
       SUM(_sample_interval * double5) AS cache_write_tokens
FROM camelrun_runs_prod
WHERE timestamp >= NOW() - INTERVAL '24' HOUR
  AND blob1 IN ('run_completed', 'run_failed', 'run_cancelled')
GROUP BY tenant_id, model, billing_mode
ORDER BY cost_usd DESC
LIMIT 100
SQL
```

### Time to first tool and first token by boot source and size (24h)

```bash
node .agents/skills/cloudflare-analytics-engine/scripts/query.mjs <<'SQL'
SELECT blob15 AS boot_source, blob16 AS size, SUM(_sample_interval) AS runs,
       quantileExactWeighted(0.5)(double14, _sample_interval) AS p50_first_tool_ms,
       quantileExactWeighted(0.9)(double14, _sample_interval) AS p90_first_tool_ms
FROM camelrun_runs_prod
WHERE timestamp >= NOW() - INTERVAL '24' HOUR
  AND blob1 IN ('run_completed', 'run_failed', 'run_cancelled') AND blob15 != '' AND double14 >= 0
GROUP BY boot_source, size ORDER BY runs DESC LIMIT 50
SQL
```

For first token use `double15` (and `double15 >= 0`); for boot use `double12` with `blob15 IN ('image', 'snapshot', 'warm', 'unknown')`.

### Run latency p50/p95 and weighted mean (24h)

```bash
node .agents/skills/cloudflare-analytics-engine/scripts/query.mjs <<'SQL'
SELECT blob6 AS model, blob5 AS status, SUM(_sample_interval) AS runs,
       quantileExactWeighted(0.50)(double1, _sample_interval) AS p50_ms,
       quantileExactWeighted(0.95)(double1, _sample_interval) AS p95_ms,
       SUM(_sample_interval * double1) / SUM(_sample_interval) AS mean_ms
FROM camelrun_runs_prod
WHERE timestamp >= NOW() - INTERVAL '24' HOUR
  AND blob1 IN ('run_completed', 'run_failed', 'run_cancelled')
GROUP BY model, status
ORDER BY p95_ms DESC
LIMIT 100
SQL
```

### Poisoned-image quarantine events (7d)

```bash
node .agents/skills/cloudflare-analytics-engine/scripts/query.mjs <<'SQL'
SELECT toStartOfDay(timestamp) AS day, blob6 AS model, blob7 AS error_code,
       SUM(_sample_interval) AS quarantine_events
FROM camelrun_runs_prod
WHERE timestamp >= NOW() - INTERVAL '7' DAY
  AND blob1 = 'poisoned_image_quarantined'
GROUP BY day, model, error_code
ORDER BY day DESC, quarantine_events DESC
LIMIT 100
SQL
```

### Newly created agents per day (7d)

This estimates `agent_created` events, corresponding to new agents if the emitter records creation once per agent.

```bash
node .agents/skills/cloudflare-analytics-engine/scripts/query.mjs <<'SQL'
SELECT toStartOfDay(timestamp) AS day,
       SUM(_sample_interval) AS created_agents
FROM camelrun_runs_prod
WHERE timestamp >= NOW() - INTERVAL '7' DAY
  AND blob1 = 'agent_created'
GROUP BY day
ORDER BY day DESC
LIMIT 8
SQL
```

### camel-bots event volume and error rate by kind (24h)

```bash
node .agents/skills/cloudflare-analytics-engine/scripts/query.mjs <<'SQL'
SELECT blob2 AS kind, SUM(_sample_interval) AS events,
       SUM(IF(double1 = 0, _sample_interval, 0)) AS failed_events,
       100.0 * SUM(IF(double1 = 0, _sample_interval, 0)) / SUM(_sample_interval) AS error_pct
FROM camel_bots_events
WHERE timestamp >= NOW() - INTERVAL '24' HOUR
GROUP BY kind
ORDER BY events DESC
LIMIT 100
SQL
```

### Top failing bots (24h)

```bash
node .agents/skills/cloudflare-analytics-engine/scripts/query.mjs <<'SQL'
SELECT blob1 AS bot_id, blob2 AS kind, blob8 AS error_kind,
       SUM(_sample_interval) AS failed_events
FROM camel_bots_events
WHERE timestamp >= NOW() - INTERVAL '24' HOUR AND double1 = 0
GROUP BY bot_id, kind, error_kind
ORDER BY failed_events DESC
LIMIT 30
SQL
```

### Wall and CPU latency by kind (24h)

Wall time uses all rows. CPU metrics use only rows where `cpu_ms >= 0`; separate queries preserve the correct denominator and exclude the `-1` missing sentinel from percentiles.

```bash
node .agents/skills/cloudflare-analytics-engine/scripts/query.mjs <<'SQL'
SELECT blob2 AS kind, SUM(_sample_interval) AS events,
       SUM(_sample_interval * double2) / SUM(_sample_interval) AS wall_mean_ms,
       quantileExactWeighted(0.50)(double2, _sample_interval) AS wall_p50_ms,
       quantileExactWeighted(0.95)(double2, _sample_interval) AS wall_p95_ms
FROM camel_bots_events
WHERE timestamp >= NOW() - INTERVAL '24' HOUR
GROUP BY kind
ORDER BY wall_p95_ms DESC
LIMIT 100
SQL
```

```bash
node .agents/skills/cloudflare-analytics-engine/scripts/query.mjs <<'SQL'
SELECT blob2 AS kind, SUM(_sample_interval) AS events_with_cpu,
       SUM(_sample_interval * double3) / SUM(_sample_interval) AS cpu_mean_ms,
       quantileExactWeighted(0.50)(double3, _sample_interval) AS cpu_p50_ms,
       quantileExactWeighted(0.95)(double3, _sample_interval) AS cpu_p95_ms
FROM camel_bots_events
WHERE timestamp >= NOW() - INTERVAL '24' HOUR AND double3 >= 0
GROUP BY kind
ORDER BY cpu_p95_ms DESC
LIMIT 100
SQL
```

### camelAI recent quota trips by app slug (24h)

Use this **supplied live-layout** query only after the schema check above. For checkout-layout data substitute `blob3 = 'quota_trip'` and `double4 AS db_bytes`.

```bash
node .agents/skills/cloudflare-analytics-engine/scripts/query.mjs <<'SQL'
SELECT timestamp, index1 AS app_slug, double5 AS db_bytes,
       _sample_interval AS represented_events
FROM chiridion_app_usage_prod
WHERE timestamp >= NOW() - INTERVAL '24' HOUR AND blob2 = 'quota_trip'
ORDER BY timestamp DESC
LIMIT 100
SQL
```

These are recent observed trips, not a complete incident list if sampled. Replace only the dataset with `chiridion_app_usage_staging` when investigating staging and verify its layout independently.

## Package and offline checks

Keep this folder self-contained when copying to `qaml-ai/camelAI`, `qaml-ai/run`, or `qaml-ai/camel-bots`. The `.claude/skills/cloudflare-analytics-engine` symlink must target `../../.agents/skills/cloudflare-analytics-engine`, with a matching `.gitignore` exception so it can be tracked.

```bash
node .agents/skills/cloudflare-analytics-engine/scripts/query.mjs --help
node --check .agents/skills/cloudflare-analytics-engine/scripts/query.mjs
node --test .agents/skills/cloudflare-analytics-engine/scripts/query.test.mjs
node .agents/skills/cloudflare-analytics-engine/scripts/query.mjs --sql "DROP TABLE camelrun_runs_prod"
```

The last command must exit 2 before authentication or any network call. Tests use injected fake fetch/auth dependencies and make no live requests. Do not test safety by trying writes against a cloud account.
