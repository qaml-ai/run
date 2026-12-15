// V2-L70. Keep the internal codes for cleanup and retries, and recognize older releases during the rollout.
const updateCodes = new Set([
  "updating", "do_update_pending", "agent_update_pending", "tenant_binding_pending", "camelfs_binding_pending",
  "camelfs_updating", "sandbox_update_pending", "github_repos_unavailable", "diff_unavailable",
  // Earlier releases named the feature that needed the new RPC.
  "settings_unavailable", "billing_paging_unavailable", "billing_settings_unavailable", "usage_by_agent_unavailable",
  "auto_top_up_unavailable", "create_only_unavailable", "history_unconfirmed", "web_tools_unconfirmed",
  "webhook_update_unavailable", "webhook_test_unavailable", "channel_agents_unavailable", "channel_secret_unavailable",
]);

export function isUpdatingCode(code: unknown, message?: unknown): boolean {
  // Old objects used this same code for policy mismatches. Only retry explicit version skew.
  if (code === "sandbox_policy_unconfirmed" && typeof message === "string") {
    return message.includes("runs code from before native credentials") || message.includes("(a rollout is in progress)");
  }
  return typeof code === "string" && updateCodes.has(code);
}

export function updateRetrySeconds(seconds = 5): number {
  return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : 5;
}

export function updatingError(code: string, retryAfterSeconds?: number) {
  return {
    code: "updating",
    ...(code !== "updating" && { legacyCode: code }),
    message: "camelRun is updating. Retry in a few seconds.",
    retryable: true,
    retryAfterSeconds: updateRetrySeconds(retryAfterSeconds),
  } as const;
}
