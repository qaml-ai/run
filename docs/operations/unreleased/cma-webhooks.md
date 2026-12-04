### Claude Managed Agents: webhooks

The Managed Agents facade now sends Anthropic's Managed Agents webhooks: the same event names and payloads
(`{ type: "event", id: "whe_…", created_at, data: { type, id, organization_id, workspace_id, … } }`), signed with
Standard Webhooks (`webhook-id`, `webhook-timestamp`, `webhook-signature`, a `whsec_` secret), so the SDK's
`client.beta.webhooks.unwrap()` verifies them unchanged.

- **Events.** Sessions (`session.status_run_started`, `session.status_idled`, `session.budget_reached`,
  `session.status_terminated`, `session.thread_created`, `session.thread_idled`, `session.outcome_evaluation_ended`,
  `session.updated`, `session.deleted`), agents, environments, vaults and vault credentials (including
  `vault_credential.refresh_failed`) and memory stores. `deployment.*` and `deployment_run.*` are in the catalog and
  ready for scheduled deployments.
- **Registering endpoints** is a camelRun extension, since Anthropic does it in its Console:
  `POST/GET /anthropic/v1/_camelrun/webhooks`, `GET/POST/DELETE …/webhooks/{id}`, `…/regenerate_signing_secret` and
  `…/test`, in the shape of Anthropic's organization webhook endpoints API, with a full-access key. At most 32
  endpoints. URLs pass camelRun's SSRF guard and must be HTTPS on port 443. The secret is sealed at rest and returned
  only on create and regenerate.
- **Delivery** uses camelRun's events queue: retries with its backoff (any non-2xx is retried, as at Anthropic), its
  dead-letter queue, and the latest attempt recorded on the endpoint (`camelrun_last_delivery`). A redirect or a URL
  that is not a public address disables the endpoint with Anthropic's `disabled_reason`.
- **Rollout.** Until an account's TenantDO runs the new code (deferred updates, up to 24 hours after the deploy), its
  webhook routes answer `503` and no event is raised.

Details: `v2/docs/compat/anthropic-managed-agents.md` (Webhooks).
