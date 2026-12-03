### Durable tasks: an explicit engine, and one for self-hosting

Durable tasks (agent deletion, the ops rollup, OpenAI automations, and the abuse stop and recovery) now run on the engine the new var `DURABLE_TASK_ENGINE` selects
([Durable tasks](self-host.md#durable-tasks)):

- `cloudflare_workflows`: Cloudflare Workflows, as before. Every Cloudflare config (production, the pilot, staging, the
  example) sets it.
- `durable_object`: camelRun's own engine, one `DurableTaskDO` per task instance (new binding `DURABLE_TASK_DO`,
  migration `durable-tasks-v1`), driven by its alarm, with Workflows' step semantics: durable step results, the
  same retries and backoff, `NonRetryableError`, sleeps, idempotent instance ids and restart. The self-host configs
  select it, so agent deletion works on plain workerd (`npm run build:self-host:workerd`), where it answered
  `503 workflows_not_configured`, and the self-host configs no longer declare Workflows.

The var is required: unset, unknown, or inconsistent with the bindings (`durable_object` with a Workflow binding too),
durable tasks answer a named `503` (`durable_task_engine_not_selected`, `durable_task_engine_unknown`,
`durable_task_engine_mismatch`, `durable_task_do_not_configured`), `npm run check:config` fails the config, and
`/v2/health/deep` `durableTasks` reports the engine (`cloudflare_workflows`, `durable_object`) or the problem. A
deploy-your-own Cloudflare config must add `"DURABLE_TASK_ENGINE": "cloudflare_workflows"` to its vars.
