/** Waits until a tenant has no abuse Workflow running (worker/src/abuse-workflows.ts), for fixtures that check outcomes. */
export async function settleAbuseWorkflows(
  tenant: { listOpenAbuseWorkflows(kind?: "stop" | "unsuspend"): Promise<string[]> },
  kind?: "stop" | "unsuspend",
  timeoutMs = 30_000,
): Promise<void> {
  const until = Date.now() + timeoutMs;
  while ((await tenant.listOpenAbuseWorkflows(kind)).length > 0) {
    if (Date.now() > until) throw new Error("abuse workflows did not finish");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Fast retries for tests: one-second steps, a single resume attempt. */
export const FAST_ABUSE_RETRIES = {
  vm: { retries: { limit: 1, delay: "1 second" as const, backoff: "constant" as const } },
  record: { retries: { limit: 10, delay: "1 second" as const, backoff: "constant" as const } },
};
