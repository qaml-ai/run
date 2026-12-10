### Held-back admin routes exposed on Hosted Tenant MCP

- Added ten resource-grouped admin tools (`admin_keys_read`, `admin_keys_write`, `admin_credentials_read`,
  `admin_credentials_write`, `admin_providers_read`, `admin_providers_write`, `admin_team_read`, `admin_team_write`,
  `admin_billing_write`, `admin_import`) in `v2/worker/src/hosted-mcp-admin.ts`, wired into
  `v2/worker/src/hosted-mcp.ts`.
- All admin tools require a tenant API key with `admin` (`*` or admin + the strictest REST scope required per action)
  and reject all OAuth MCP sessions (`disallowOAuth: true`, omitted from `tools/list` and refused on `tools/call`).
- All write actions and plaintext secret reads (`read_notify_secret`) require explicit `confirm: true`.
- Shared Response-free core logic with REST in `v2/worker/src/tokens.ts`, `v2/worker/src/providers.ts`,
  `v2/worker/src/team-service.ts`, `v2/worker/src/billing-stripe.ts`, and `v2/worker/src/compat/*` (preserving SSRF checks,
  self-escalation guards, `409 cannot_revoke_active_key`, team admin/last-admin checks, and billing limits).
- Added structural sensitivity metadata and boundary protection (`v2/worker/src/lib/sensitive-mcp.ts`,
  `v2/worker/src/funnel-analytics.ts`, `v2/worker/src/analytics.ts`, `v2/worker/src/lib/reliable.ts`,
  `v2/worker/src/lib/redact.ts`, `v2/worker/src/pi/extensions.ts`, `v2/worker/src/mcp.ts`,
  `v2/worker/src/pi/engine-run-tracker.ts`, `v2/worker/src/pi/codemode-attachments.ts`,
  `v2/worker/src/pi/history-index.ts`, `v2/worker/src/pi/migrate.ts`, and `v2/worker/src/ops-transcripts.ts`):
  tools tagged `_meta["camelrun/sensitive"]: true` are skipped during agent MCP tool installation (direct or
  codemode) so admin secrets cannot enter agent transcripts or search indexes, and `admin_team_read` omits join `url`
  links from invites.
- Documented in `docs/guides/mcp-server.md` (`Admin tools (API-key only)`), including explicit confirmation that no
  public REST route exists for account or tenant deletion.
