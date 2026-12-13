/** Readable Hosted MCP errors (hosted-mcp.ts `errorText`): what to do about a refusal, not only its code. */

/**
 * What a model (and its person) can do about a funding (402) or limit (429) refusal, appended to the error so a local
 * agent does not retry blindly or tell its person something vague.
 */
export function errorGuidance(apiErr: { status: number; code: string; retryAfterSeconds?: number; starterCreditModel?: string }): string {
  const retry = apiErr.retryAfterSeconds !== undefined ? ` Retry in about ${Math.max(1, Math.ceil(apiErr.retryAfterSeconds))} s.` : "";
  if (apiErr.status === 402) {
    switch (apiErr.code) {
      case "insufficient_credits":
        if (apiErr.starterCreditModel) {
          return " Nothing was started; whoami shows your balance and starterCreditModel.";
        }
        return " Nothing was started: the account is out of credit. Tell your person to add credit (console Billing, or auto top-up), then retry; whoami shows the balance.";
      case "monthly_cap_exceeded":
        return " Nothing was started: the account reached its monthly spending cap. Tell your person to raise the cap (console Billing) or wait for the next month (UTC).";
      default:
        return " The task's own budget is spent. Retry with a larger budgetUsd only if the work is worth it.";
    }
  }
  if (apiErr.status === 429) {
    switch (apiErr.code) {
      case "concurrency_limit_exceeded":
      case "admission_queue_full":
        return ` Too many agents are busy on this account.${retry} Wait for running tasks (task_status), lower concurrency, or stop some (task_cancel).`;
      case "new_tenant_run_quota":
      case "new_tenant_vm_quota":
      case "new_tenant_storage_quota":
        return ` A new account's quota is used up.${retry} It rises as the account ages or adds credit.`;
      default:
        return `${retry || " Retry later."} Do not retry in a tight loop.`;
    }
  }
  return "";
}
