### Ops alerts by email

The ops alert tenant can receive all alerts by email, with or without webhooks. Verify delivery with the tenant's
API key using `POST /v2/ops-alerts/test` or the hosted MCP tool `webhooks_write` with `action: "test_ops_alert"`.

#### Config changes

Set the optional `OPS_ALERT_EMAIL` var to comma-separated recipients on the API and tenant Workers. Email delivery needs
the existing `EMAIL` binding. Production now requires `OPS_ABUSE_ALERT_TENANT_ID` on both Workers. See `v2/docs/MONITORING.md`.
