# Signup abuse operations

The `/ops` dashboard, `/ops/api` proxy and `/ops/mcp` share the existing operator authorization check.
No new operator credential is introduced. Browser mutations require the same-origin
`X-Agent-Runtime-Console: 1` header; the dashboard sends it. The backend requires its existing admin key.
Only the authenticated ingress supplies `X-Ops-Viewer` for browser and OAuth clients.

## Inspect an account

Open an account from an ops report. **Signup and abuse controls** shows its email verification state,
provider, quota exemption, UTC daily run and VM usage, stored R2 bytes, suspension reason and recorded history.
The backend report is `GET /v2/admin/ops/account?tenant=<tenantId>&days=30`.
Live account state is under `account.abuse`; historical-only accounts omit this field.

`eligible` says whether new-account quotas currently apply. Paying, operator, staff and older accounts retain
visibility without receiving new-account quotas. Unverified password status is recorded for the future email
verification flow; it does not prevent existing password accounts from signing in.

## Suspend an account manually

`POST /v2/admin/ops/account/suspend` (ops MCP `suspend_account`) suspends an account on an operator's decision.
It requires a reason and records the operator (`operator_suspended` in the account history). A manual suspension
is always enforced, whatever `AUTO_SUSPEND_MODE` or anomaly eligibility says: every API-key, agent-token and OAuth
request (REST and hosted MCP), run (API, schedule, channel or webhook) and VM start or command answers
403 `tenant_suspended` ("This account is suspended. Contact support."). The operator's reason is not shown to the
customer. Running VMs are stopped by the abuse stop with its final checkpoint, as an enforced automatic suspension
does; the response lists `vmsStopping` and counts lineages it could not inspect (`vmLookupFailures`). The stop runs
as a Cloudflare Workflow, `abuse-stop-<tenant>-<eventId>`, one step per VM: `workflow` in the response gives its
`instanceId` and status (`started`, `joined`, or `not_configured` on a deployment without Workflows, where nothing is
stopped), and `GET /v2/admin/ops/account/abuse-workflow?tenantId=…&instanceId=…` (ops MCP `abuse_workflow_status`)
its progress and per-VM outcome. A VM whose checkpoint keeps failing (`vm_recovery_required`) is not retried: it is
listed under `recoveryRequiredVms` and alerted. The alarm keeps sampling each VM every minute and starts the same
Workflow when an automatic suspension or the daily VM quota needs a stop. Console
sign-in still works and shows the suspension. `account.abuse` reports `suspended`, `suspensionKind`
(`manual` or `automatic`), `suspensionEnforced`, `reason` and `suspendedAt`. Unsuspend lifts it.

```json
{ "tenantId": "tnt_example", "reason": "Confirmed abuse report" }
```

## Restore access or raise a quota

Use **Unsuspend** with a reason after reviewing the anomaly. This restores admission and preserves the account's
stored data. It resets today's run/VM usage and the anomaly streak, clears pending abuse-stop flags, and resumes
retained paused VMs. VMs that were already retired can be booted again. Storage byte usage and audit history remain.
Each retained VM is attempted independently. A failed resume does not prevent account access or other VMs from
being restored. With no retained VM, access returns at once. Otherwise the recovery runs as a Cloudflare Workflow,
`abuse-unsuspend-<tenant>-<n>`: one step per VM (resume, retried; `vm_recovery_required` is final), then a step that
lifts the suspension, records the outcome and sends the alert. The response's `workflow` names it (a second
unsuspend while it runs joins it) and `vmRecovery` is empty; `abuse_workflow_status` reports each VM's outcome
(`ok`, and the error of a failed one). The alarm stops nothing while a recovery runs. Both run on the deployment's durable-task engine (`DURABLE_TASK_ENGINE`: Cloudflare
Workflows, or the `durable_object` engine of the self-host configs). With no engine for them, unsuspending an
account with retained VMs answers that engine's `503` (`workflows_not_configured`, `durable_task_engine_not_selected`, ...). Those VMs remain listed under `account.abuse.recoveryRequiredVms`; retry **Resume retained VMs** or
force-retire an unrecoverable VM. The dashboard displays every resume result.

`POST /v2/admin/ops/account/unsuspend`:

```json
{ "tenantId": "tnt_example", "reason": "Reviewed the workload with the account owner" }
```

Use **Raise quota** to set one or more account-specific values. Values are whole numbers and may only increase.
VM quota is minutes per UTC day; run quota is admissions per UTC day; R2 quota is stored bytes.
The service records the operator and the new values.

`POST /v2/admin/ops/account/abuse-quota`:

```json
{ "tenantId": "tnt_example", "vmMinutesPerDay": 120, "runsPerDay": 500, "r2Bytes": 2147483648 }
```

The corresponding MCP tools are `unsuspend_account` and `raise_abuse_quota`, with the same payloads.
These are explicitly mutating tools. A request to read a report does not authorize changing account access.

Use `POST /v2/admin/ops/account/reset-usage` with `{ "tenantId": "tnt_example", "reason": "Corrected VM accounting" }`
to reset today's run/VM counters and anomaly streaks without changing suspension or stored bytes. The MCP tool is
`reset_abuse_usage`.

A VM whose checkpoint fails five times remains paused for recovery. Use unsuspend to resume it, or explicitly
force-retire it with `POST /v2/admin/ops/account/force-retire`:

```json
{ "tenantId": "tnt_example", "vmId": "vm_example", "reason": "Recovery exhausted", "confirm": true }
```

The `force_retire_vm` MCP tool takes the same fields. This can discard uncheckpointed VM data and requires
explicit confirmation; committed objects remain. The dashboard exposes both recovery actions with a reason.
During deferred upgrades, unavailable recovery methods return `abuse_upgrade_pending`; retry after the object upgrades.
Only a missing method is reported as upgrade pending. Backend failures retain their original error code and message.
A VM that exhausts checkpoint retries records `vm_recovery_required` and alerts through the configured ops webhook
as `tenant.vm_recovery_required`. Repeated checks retain one pending alert until that VM is recovered or retired.

`GET /v2/admin/ops/legacy-github-inventory` (MCP `legacy-github-inventory`) returns the read-only count
`githubAliasOnlyAccounts`. Those accounts need a matching provider-verified email to bind their immutable GitHub ID.

## Inventory existing storage

Before enabling storage quotas for legacy tenants, inventory their existing media, skills and camelFS objects:

`POST /v2/admin/ops/account/storage-inventory`:

```json
{ "tenantId": "tnt_example" }
```

The response is `{ "done": false, "phase": "media", "objects": 1000, "bytes": 8192, "status": { ... } }`.
Counts describe the current page; `status.usage.r2Bytes` includes the accumulated stored-byte inventory.
Repeat the request until `done` is `true` for every legacy tenant before enabling their storage quotas.
Each request performs bounded work and saves its cursor. Interrupted calls can be retried safely.
Missing objects and pruned history are recorded in the `skipped` count and do not abort the inventory.
The action preserves data and records the operator in Worker logs.

The matching MCP tool is `inventory_account_storage`, with the same `tenantId` payload. It is explicitly mutating
because it advances the inventory cursor and updates usage. There is no dashboard control for this setup action.

## Manage invites

The dashboard's **Signup invites** dialog lists invite IDs, notes, expiry, remaining uses and revocation state.
The code is shown only in the mint response and cannot be recovered from the list. The service stores a hash,
not the plaintext code. Send the code to the intended recipient through an approved channel.

| Backend route | Action |
|---|---|
| `GET /v2/admin/ops/invites` | List metadata without secret codes |
| `POST /v2/admin/ops/invites` | Mint an invite |
| `POST /v2/admin/ops/invites/revoke` | Revoke by invite ID |

Example mint payload:

```json
{ "expiresInHours": 24, "uses": 1, "note": "Pilot account" }
```

Omitting lifetime and use count uses the service defaults: 168 hours and one account. The dashboard initially
shows 24 hours and one account. Minting returns `{ "invite": { "id": "...", "code": "...", ... } }`.
Revoke with `{ "id": "<id from the list or mint response>" }`; existing accounts remain intact.

The MCP report tool is `invites`. The mutating tools are `mint_signup_invite` and `revoke_signup_invite`.
Mint is not idempotent: if its response is lost, inspect the invite list before creating another code.
All responses use `Cache-Control: no-store`.
