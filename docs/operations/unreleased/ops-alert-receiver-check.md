### Ops alerts: the health check now checks the receiver

- The ops `health` report's `ops_alerts` check used to be `ok` as soon as `OPS_ABUSE_ALERT_TENANT_ID` was set. It now
  reads that tenant: `bad` when the tenant does not exist or none of its enabled webhooks subscribes to ops alerts,
  `warn` naming the alert types no webhook subscribes to, `ok` only when every ops alert type has a receiver.
- An ops alert delivered to the ops alert tenant when no enabled webhook there subscribes to its type now logs
  `ops_alert_undelivered` at error level instead of being dropped quietly.
- The setup in `v2/docs/MONITORING.md` now subscribes the receiver to every event. The old list left out
  `ops.speed_alert`, `ops.event_dead_lettered`, `tenant.vms_stopped` and `tenant.vms_resumed`.
