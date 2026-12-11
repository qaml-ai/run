/**
 * Open Chromium (Browser Run) sessions one tenant may hold across all its agents, unless an operator set the tenant's
 * own `browserSessionLimit` (`PATCH /v2/admin/ops/account`). Counted in the TenantDO (`browser_session_leases`).
 */
export const BROWSER_TENANT_SESSION_LIMIT_DEFAULT = 20;
