# Hosted v3 MCP and the CLI

All 85 hosted v3 MCP tools have a distinct CLI command.
The CLI now offers command-specific help, named flags, readable terminal output
and JSON for scripts. No tool is excluded.

[CLI examples](../../packages/cli/README.md#opt-in-to-v3) · [REST reference](README.md#all-operations)

## Audit

The **Before** column describes how to supply inputs beyond the path arguments.
It records the CLI at `c619818e3`. “New” marks later additions.
“Direct” means the operation already took just the listed arguments. All responses
were JSON, one request at a time. The **Now** column highlights examples of the
available options. Run any command with `--help` for the full list. Every command
accepts `--json`. Raw `--query`, `--config` and `--data` still work.

For agent creation, replacement and updates, `--query secretsFrom=help` is equivalent to `--secrets-from help`.
OpenAPI declares `secretsFrom` as a query parameter on all three operations.
Keep the source outside the JSON supplied with `--data` or `--config`.

| MCP tool | CLI command | Before | Now |
| --- | --- | --- | --- |
| `get_me` | `camelrun v3 me get` | Direct | Team and busy sessions |
| `get_limits` | `camelrun v3 limits get` | Direct | Rate and concurrency limits |
| `get_billing` | `camelrun v3 billing get` | Query | `--no-detail`, `--limit`, `--cursor`, `--all` |
| `get_usage` | `camelrun v3 usage get` | Query | `--by session` shows costs, responses, tokens, timings and models. Use `--session` for one session. |
| `list_experiments` | `camelrun v3 experiments list` | Direct | Experiment table |
| `get_experiment` | `camelrun v3 experiments get <id>` | Direct | State and candidate details |
| `get_experiment_results` | `camelrun v3 experiments results <id>` | Direct | Arm comparison |
| `list_people` | `camelrun v3 people list` | Query | `--seen`, `--since`, `--goal-hit`, `--all` |
| `get_person` | `camelrun v3 people get <personId>` | Direct | ID or alias lookup |
| `list_goals` | `camelrun v3 goals list` | Query | `--session`, `--enabled`, `--no-enabled` |
| `get_goal` | `camelrun v3 goals get <slug>` | Direct | Goal and matcher |
| `list_customer_events` | `camelrun v3 events list` | Query | `--name`, `--person-id`, `--session`, `--run-id`, `--all` |
| `list_admission_events` | `camelrun v3 admission-events list` | Query | `--kind`, `--origin`, `--error-code`, `--all` |
| `summarize_admission` | `camelrun v3 admission-events summary` | Query | `--group-by`, `--days`, `--actor` |
| `query_sql` | `camelrun v3 analytics sql <sql>` | Body | Positional SQL or `--sql`, `--limit`, `--schema-version` |
| `list_webhooks` | `camelrun v3 webhooks list` | Direct | Subscriptions and schema versions |
| `create_webhook` | `camelrun v3 webhooks create` | Body | `--webhook-url`, `--events`, `--schema-version`, `--yes` |
| `update_webhook` | `camelrun v3 webhooks update <id>` | Body | `--no-enabled` or `--events` / `--webhook-url` with `--yes` |
| `test_webhook` | `camelrun v3 webhooks test <id>` | Direct | Send a test delivery |
| `delete_webhook` | `camelrun v3 webhooks delete <id> --yes` | Direct | Confirmed deletion |
| `get_credential` | `camelrun v3 credentials get <key>` | New | Metadata including AWS trust settings |
| `put_credential` | `camelrun v3 credentials put <key> --yes` | New | `--aws-role-arn`, `--env-name`, `--allowed-hosts` |
| `delete_credential` | `camelrun v3 credentials delete <key> --yes` | New | Confirmed deletion |
| `get_slot_history` | `camelrun v3 slots history` | New | `--since`, `--until`, `--bucket-ms`, `--group-by`, `--agent`, `--cursor` |
| `create_agent` | `camelrun v3 agents create` | Body | `--slug`, `--name`, `--instructions`, `--model`, `--handoff-tools`, `--secrets-from` |
| `list_models` | `camelrun v3 models list` | New | `--include unavailable --key-scope work --all` |
| `get_model` | `camelrun v3 models get <id>` | New | Full ID and optional `--key-scope` |
| `list_agents` | `camelrun v3 agents list` | Direct | Agent table with configured handoff tools |
| `get_agent` | `camelrun v3 agents get <agent>` | Direct | Defaults and revision |
| `replace_agent` | `camelrun v3 agents replace <agent>` | Body | Full defaults including `--handoff-tools`, `--secrets-from` |
| `update_agent` | `camelrun v3 agents update <agent>` | Body | Selected defaults, `--name`, `--handoff-tools '[]'` to clear, `--secrets-from` |
| `delete_agent` | `camelrun v3 agents delete <agent> --yes` | Direct | Confirmed deletion, sessions kept |
| `create_session` | `camelrun v3 sessions create` | Body + retry key | `--agent`, `--key`, `--handoff-tools`, `--idempotency-key` |
| `list_sessions` | `camelrun v3 sessions list` | Query | `--agent`, `--state`, `--person`, `--include-system`, `--model-differs`, `--all` |
| `get_session` | `camelrun v3 sessions get <session>` | Direct | Settings, state and latest indexed `handedOff` |
| `delete_session` | `camelrun v3 sessions delete <session> --yes` | Query | `--keep-repo` |
| `get_session_deletion` | `camelrun v3 sessions deletion <session>` | Direct | Deletion progress |
| `reset_session_models` | `camelrun v3 sessions reset-models` | New | `--ids` or `--model-differs`, `--agent`, `--dry-run`, `--cursor`, `--all` |
| `update_session_config` | `camelrun v3 sessions config <session>` | New | `--instructions`, `--system-prompt`, `--tools`, `--mcp-servers`, `--builtins`, `--builtin-tools`, `--skills`, `--approval-required`, `--sandbox` |
| `update_session_model` | `camelrun v3 sessions model <session>` | Body | `--model`, `--expected-model`, `--key-scope` |
| `update_session_spend_limit` | `camelrun v3 sessions spend-limit <session>` | Body | `--spend-limit-usd`, `--expected-spend-limit-usd` |
| `ensure_session_repo` | `camelrun v3 sessions repo <session>` | Direct | Repository details |
| `upload_files` | `camelrun v3 sessions upload <session> <file>...` | New | Local paths or `--files` JSON. Reuse `--json` output with `sessions run --config`. |
| `send_message` | `camelrun v3 sessions message <session> <prompt>` | Body + retry key | `--files`, `--actor`, `--wait` or `--stream` |
| `start_run` | `camelrun v3 sessions run <session> <prompt>` | Body + retry key | `--files`, `--output-schema`, `--no-wait`, `--stream` |
| `list_session_runs` | `camelrun v3 sessions runs <session>` | Direct | Open and recent runs with handoff receipts |
| `get_session_run` | `camelrun v3 sessions get-run <session> <runId>` | Query | `--by`, `--include`, `--response-offset`, `--all` or `--follow` |
| `list_session_calls` | `camelrun v3 sessions calls <session> <runId>` | Query | `--response-offset`, `--all` |
| `get_session_run_artifacts` | `camelrun v3 sessions artifacts <session> <runId>` | Query | `--kind`, `--branch`, `--offset`, `--all` |
| `cancel_session_run` | `camelrun v3 sessions cancel-run <session> <runId>` | Direct | Run status |
| `replay_run` | `camelrun v3 sessions replay <session> <runId>` | Body | `--turn`, `--at-seq`, `--overrides`, `--trials`, `--tools recorded`, `--budget` |
| `get_replay` | `camelrun v3 replays get <id>` | New | `--no-results`, `--results-limit`, `--results-cursor`, `--cursor`, `--all` |
| `cancel_replay` | `camelrun v3 replays cancel <id>` | New | Replay status |
| `abort_session` | `camelrun v3 sessions abort <session>` | Body | `--keep-queued`, `--supersede-inputs` |
| `list_events` | `camelrun v3 sessions events <session>` | Query | `--run-id`, `--after`, `--all` or `--follow` |
| `get_history` | `camelrun v3 sessions history <session>` | Query | `--before` or `--after`, `--limit`, `--all` |
| `import_history` | `camelrun v3 sessions import-history <session>` | Body | `--messages`, `--append`, `--compaction` |
| `compact_session` | `camelrun v3 sessions compact <session>` | Body | `--summary`, `--keep-last` |
| `reset_context` | `camelrun v3 sessions reset-context <session>` | Body | `--summary`, `--keep-last` |
| `fork_session` | `camelrun v3 sessions fork <session>` | Body | `--key`, `--at-seq`, `--at-commit`, `--fork-repo` |
| `list_inputs` | `camelrun v3 sessions inputs <session>` | Direct | Pending runs and workflow waits |
| `answer_input` | `camelrun v3 sessions answer <session> <inputId>` | Body | `--answer`, `--approved`, `--no-approved`, `--wait` |
| `start_workflow` | `camelrun v3 workflows start <session>` | New | `--code`, `--request-id`, `--validate-only` |
| `list_workflows` | `camelrun v3 workflows list <session>` | New | `--limit`, `--status`, `--cursor`, `--all` |
| `get_workflow` | `camelrun v3 workflows get <session> <workflowId>` | New | Record and result |
| `resume_workflow` | `camelrun v3 workflows resume <session> <workflowId>` | New | `--budget-usd` |
| `cancel_workflow` | `camelrun v3 workflows cancel <session> <workflowId>` | New | Stop work |
| `start_workflow_entry` | `camelrun v3 workflows start-entry` | New | `--code`, `--repo`, `--request-id`, `--validate-only` |
| `get_workflow_entry` | `camelrun v3 workflows get-entry <handle>` | New | `--cursor`, `--wait-seconds` |
| `cancel_workflow_entry` | `camelrun v3 workflows cancel-entry <handle>` | New | Stop by handle |
| `validate_workflow` | `camelrun v3 workflows validate` | New | `--code`, `--budget-usd` |
| `create_schedule` | `camelrun v3 sessions schedule <session>` | Body | `--prompt`, `--cron`, `--interval-seconds`, `--run-at` |
| `list_schedules` | `camelrun v3 sessions schedules <session>` | Direct | Session schedules |
| `delete_schedule` | `camelrun v3 sessions delete-schedule <session> <scheduleId> --yes` | Direct | Confirmed deletion |
| `dream` | `camelrun v3 sessions dream <session>` | Direct | Memory consolidation |
| `run_stateless` | `camelrun v3 runs stateless <input>` | Body | Positional input, `--images`, `--tools`, `--output-schema` |
| `list_issues` | `camelrun v3 issues list` | Query | `--state`, `--agent`, `--recovered`, `--all` |
| `get_issue` | `camelrun v3 issues get <id>` | Direct | State and history |
| `update_issue` | `camelrun v3 issues update <id>` | Body | `--state open`, `--state ignored` or `--state resolved` |
| `list_runs` | `camelrun v3 runs list` | Query | `--agent-id`, `--status`, `--person-id`, `--handed-off`, `--all` |
| `summarize_runs` | `camelrun v3 runs summary` | Query | `--group-by`, `--days`, `--handed-off` or `--no-handed-off` |
| `get_run` | `camelrun v3 runs get <runId>` | Query | `--include`, `--all` or `--follow` |
| `list_calls` | `camelrun v3 runs calls <runId>` | Query | `--response-offset`, `--all` |
| `get_run_artifacts` | `camelrun v3 runs artifacts <runId>` | Query | `--kind`, `--mount-path`, `--offset`, `--limit`, `--all` |
| `cancel_run` | `camelrun v3 runs cancel <runId>` | Direct | Run status |

`sessions message` and `sessions run` take `--files` as a JSON array of
workspace references with `path`, `commit` (64 lowercase hex digits) and `contentType`.
[Upload new content first](README.md#attach-files).

## Agent and model inputs in OpenAPI

The [generated OpenAPI](openapi.json) describes agent defaults such as `--skills`,
`--sandbox` and `--workspace`. REST accepts defaults at the top level or inside
`config`. Choose one form per request. Keep `name` and `slug` at the top level
and pass `secretsFrom` in the query. PATCH changes only the supplied fields.
PUT replaces all defaults.

`sessions model` accepts `--key-scope` (`keyScope`) alongside `--model` and
`--expected-model`. Omit it to keep the current scope or send JSON `null` over
REST to clear it. On `models list` and `models get`, `keyScope` is a query
parameter for checking availability.

## Session and run inputs in OpenAPI

- `sessions create` accepts `--skills`, `--sandbox`, `--workspace` and `--prompt`.
- `sessions config <session> --sandbox '{"instanceType":{"vcpu":8,"memoryMib":24576,"diskMb":40000}}'`
  replaces the whole sandbox on an existing session. Include any other sandbox settings to keep.
  Use `--sandbox null` to clear the environment and restore the default size.
- `sessions message` and `sessions run` accept `--max-steps` to limit the number of steps in a run.
- `sessions import-history` accepts `--compaction` as JSON.
- `runs stateless` takes `--images` as a JSON array with `mediaType` and base64 `data` per image.
- `sessions schedule` takes `--run-at` (`runAt`) as an ISO timestamp or Unix milliseconds.
  Omit cron and interval for a one-time schedule. Use `--workflow` with a JSON
  workflow instead of `--prompt` to schedule a workflow.
- `sessions replay` requires a positive spending cap, for example `--budget '{"maxSpendUsd":1}'`.

## Tool handoffs

#2073 added fields to existing tools. `--handoff-tools` takes comma-separated
names or a JSON array of tools already available to the agent. A new session
inherits the agent's list unless you override it. Use `--handoff-tools '[]'` to clear it.

```sh
camelrun v3 agents update help --handoff-tools transfer_to_support
camelrun v3 sessions create --agent help --key ticket-42
camelrun v3 runs list --handed-off --all --json
camelrun v3 runs summary --no-handed-off --group-by session
```

Omit the filter to include both groups. The CLI uses the server's `handedOff`
value. An acknowledged handoff that ends the run successfully has a `handoff`
receipt with the tool name, call ID and end time. A session reflects its latest
indexed run. See [handoff semantics](README.md#handoffs).

## Boundaries and checks

The [Worker manifest](../../v2/worker/src/v3-routes.ts) drives both REST registration
and [hosted v3 tools](../../v2/worker/src/v3-mcp.ts). The [MCP integration test](../../v2/tests/v3-mcp.test.ts)
checks live `tools/list` in workerd against that registry and checks the input
schemas against the [CLI field table](../../packages/cli/src/v3-fields.ts).
Path parameters are positional. Named webhook destination and event flags require
`--yes`. Raw webhook bodies supplied through `--data` or `--config` bypass that
confirmation. The [CLI guard](../../packages/cli/test/v3-parity.test.ts)
compares the SDK routes and CLI commands with that manifest and checks each help page
and audit row. It parses sample values for each declared flag and checks the
resulting query, typed request body or idempotency header.
New tools and inputs need CLI support in the same change.

The SQL and webhook schema work in #2057 and #2058 feeds the v3 contract from
#2060, #2069 and #2078. The CLI uses the REST responses, including full SQL rows.
Use `--schema-version` to select the supported schema. Only the API base URL uses
`--url`. Session tokens and generated webhook signing secrets stay out of CLI output.
For a retry-key lookup, use `sessions get-run <session> <key> --by idempotency-key`.
The MCP schema also lists `by` for `get_run`, but the flat REST route discards it
and looks up the run by ID.

Tools, skills, sandbox environments and vault references are **configuration** in
v3. Use `--tools`, `--builtin-tools`, `--mcp-servers`, `--skills`, `--sandbox`,
`--workspace`, `--network` and `--credentials` on agents or new sessions.
Use `--github-repos` when creating a session. Agent writes reject repository
attachments even though the CLI parses the flag. Use stored credential names.
Attach files to runs with `--files`, read changes with `artifacts`, and inspect tool calls with `calls`.

The top-level CLI still uses v2. It covers login, models, agents, runs, streaming,
history, keys, task handoff, GitHub credentials and repository transfers.
A v2 agent key identifies a v3 session. Top-level `stream` uses the v2 event stream.
V3 follows JSON event pages. The separate `/mcp` and `/v2/mcp` catalogs include
standalone skill management and secret value rotation. General repository operations and vendor
environment APIs are separate too. These have no standalone `/v3/mcp` tools.
See [What still needs v2](migration.md#what-still-needs-v2) for routes by job
and the [v2 parity map](../../v2/worker/src/mcp-parity.ts) for that boundary.
