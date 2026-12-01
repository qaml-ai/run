# Scheduled agents and email reports

> **Retired v1 API.** This page documents the v1 API (`/v1`) and v1 SDKs, retired on 2026-11-21; production answers `410 V1_OPERATION_RETIRED`. For v2 see the [quickstart](../quickstart.md), [concepts](../concepts.md) and the [v2 API reference](../../v2/docs/API_V2.md).

Open an agent in the console and select **Schedules**. Enter its task, choose
Daily or Weekdays, set the local time and IANA time zone, and optionally add an
email recipient and subject. The agent needs no application process to stay
connected when it uses built-in tools. Its instructions and saved files are
available at every wake-up; each run is recorded in its history.

For example, `POST /v1/agents/{id}/schedules`:

```json
{
  "text": "Research today's developments, save the report, and return the complete report with source links.",
  "calendar": {
    "time": "08:00",
    "timeZone": "America/Chicago",
    "daysOfWeek": [1, 2, 3, 4, 5]
  },
  "email": { "to": "reader@example.com", "subject": "Daily research", "format": "markdown" }
}
```

Omit `daysOfWeek` to run daily. Sunday is 0 and Saturday is 6. Calendar schedules
keep their local time through daylight saving changes. Each calendar wake-up includes
its scheduled UTC time and local edition date, so report dates do not depend on
what the model infers from search results. A missing local time is
skipped; a repeated local time runs once. Missed occurrences are skipped after
recovery. Calendar cannot be combined with `at`, `inSeconds`, or `everySeconds`;
those existing one-off and interval options continue to work.

Email delivery sends the successful run's complete final reply. Choose `email.format`
to match what the agent returns:

- `markdown` (default): basic HTML formatting for headings, lists, tables and source
  links, with the original Markdown as the plain-text alternative. Raw HTML is
  escaped and images remain links.
- `html`: sends the agent's HTML unchanged, including its own styling or template,
  and generates a plain-text alternative. The platform adds no layout or branding.
- `text`: sends only plain text, without HTML or Markdown conversion.

The format is also selectable in the console. Custom templates belong in the
agent's instructions or saved files; the platform does not require a particular
report layout. Have the agent
include its report in that reply, not just a saved-file path. Failed or empty
runs are not emailed. Delivery state is visible in the Schedules tab and at
`GET /v1/agents/{id}/schedule-deliveries`. Delivery waits durably for the run to
finish and retries transient mail errors. SES delivery is at least once: a lost
send acknowledgement can cause a duplicate. The email recipient is configured
by the owner through the API or console, not by the agent's scheduling tool.
Use your sign-in email or a verified recipient from Billing → email alerts.
Operator-configured tenants can use other recipients. Suppressed addresses are
refused, and recipient eligibility is checked again before each delivery.

On self-hosted runtimes, scheduled email uses the SES account-mail configuration
(`AGENT_ACCOUNT_EMAIL_FROM`, with provider `ses`, and its region and configuration
set). Without it, schedules with email are refused. Existing schedules without
email are unaffected. TypeScript accepts `calendar` and `email` in `schedule()`;
Python accepts the same dictionaries. The MCP `add_schedule` tool accepts both fields. The schedule builtin also accepts
`calendar` for the agent's own wake-ups.

### Cron, fresh sessions, and run now

Use `cron: {"expression":"0 9 * * 1-5","timeZone":"America/Chicago"}`
for weekday mornings. Cron has five numeric fields: minute, hour, day of month,
month, weekday (Sunday 0 or 7). Lists, ranges and positive steps are supported.
When both day fields are restricted, either can match. Do not combine cron with
calendar, at, inSeconds, or everySeconds. Missing DST minutes are skipped;
repeated DST minutes fire twice. Existing calendar schedules still fire once
in a repeated hour. Missed occurrences are skipped after delivery.

`sessionMode` defaults to `continue`, including on existing schedules. With
`fresh`, the owner must have a definition. Each occurrence creates a separate
agent from the definition's current revision, including its configured tool
credentials and mounts. Optional schedule `mounts` override the definition's
mounts for fresh runs. Definition changes apply to later runs. The run's agent
appears in the agent list and expires seven days after creation; its history is
available through its normal agent routes until then. Deleting a schedule does
not delete previously created run agents.

`spendLimit: {"usd": 1}` caps each occurrence using the runtime's existing
per-request spend enforcement. It applies to both session modes; reaching it
returns the existing spend-limit outcome. Account and agent limits also apply.

`POST /v1/agents/{agent}/schedules/{schedule}/run` starts an occurrence immediately
and returns HTTP 202 with `{agent, requestId, record}`. It does not change the
next scheduled time. Every call starts a new occurrence. Read the request at
`GET /v1/agents/{agent}/requests/{requestId}`. The schedule owner's
`GET /v1/agents/{agent}/schedule-deliveries` lists the latest 100 occurrences,
with their run agent, stored outcome and cost, and optional email
state. History may expire before the delivery metadata.

The agent-local `schedule` builtin continues its own session; fresh mode is
configured through the owner API, SDK, CLI, or MCP `add_schedule`.

TypeScript: `agent.runSchedule(id)`. Python: `agent.run_schedule(id)`.
CLI: `camelrun schedules add <agent> --text 'Report' --cron '0 9 * * 1-5'
--time-zone America/Chicago --session-mode fresh --spend-limit 1`, then
`camelrun schedules run <agent> <scheduleId>`.

Fresh schedules must be at least five minutes apart: `everySeconds` must be 300
or more, and cron expressions cannot select minutes less than five minutes apart.
Each schedule can have at most 200 unexpired run agents. A trigger above that cap
fails with `This schedule already has 200 live run agents; delete or wait for a run agent to expire`.
Run agents expire after seven days. Delivery summaries for all session modes are
removed after 30 days, in batches of at most 500 rows.

`GET /v1/agents/{id}/schedule-deliveries` returns stored run summaries: `runId`,
`agent`, `state`, `error`, `cost` (USD), `createdAt`, and `endedAt`. Email status is
separate in `emailState` and `emailError`. It no longer embeds the full `record`.
Use the run's agent and request ID to read its history while the agent is retained.
Code schedules cannot set `spendLimit`.
