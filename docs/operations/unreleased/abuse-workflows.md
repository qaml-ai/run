### Abuse stops and operator recoveries run as Workflows

Stopping a suspended tenant's VMs and resuming them on unsuspend move out of TenantDO's alarm and the operator's
request into two Cloudflare Workflows, each VM in its own retried step:

- **`abuse-stop-<tenant>-<eventId>`** stops each VM with its final checkpoint. It runs for an operator suspension, and when the alarm's per-VM sampling (kept in the DO) finds an automatic suspension or the daily VM quota needs a stop.
- **`abuse-unsuspend-<tenant>-<n>`** resumes each held VM and then lifts the suspension.

`vm_recovery_required` is final (`NonRetryableError`): the VM is listed for operator recovery. The last step records the outcome and sends the ops alert (`tenant.vms_stopped`, `tenant.vms_resumed`, or `tenant.vm_recovery_required`). The in-memory recovery guard is gone: a running recovery is persisted, so the alarm stops nothing under it across evictions.

- **Ops API and MCP:** `account/suspend` and `account/unsuspend` (MCP `suspend_account`, `unsuspend_account`) return `workflow: { instanceId, kind, status }`. Unsuspend's `vmRecovery` is empty while its Workflow runs. A new read, `GET /v2/admin/ops/account/abuse-workflow` (MCP `abuse_workflow_status`), reports progress and per-VM outcomes. The console's account dialog follows the recovery until it finishes.
- **Engines:** both are durable tasks, so the self-host configs run them on the `durable_object` engine ([Durable tasks](self-host.md#durable-tasks)). With no engine for them, a stop is reported `not_configured` (nothing runs inline), and unsuspending an account with held VMs answers the engine's `503` (`workflows_not_configured`, ...).
- **Configuration:** new Worker bindings `ABUSE_STOP_WORKFLOW` and `ABUSE_UNSUSPEND_WORKFLOW` in the Cloudflare configs. See `v2/docs/SIGNUP_ABUSE_OPS.md`.
