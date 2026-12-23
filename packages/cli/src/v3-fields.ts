// Keep this table dependency-free so the workerd tools/list test can check it before the SDK builds.
// Only describe CLI syntax here. The API validates the actual configs, filters and limits.
export type Fields = Record<string, "text" | "number" | "integer" | "boolean" | "json" | "list" | "sequence" | "answer">;
const defaults: Fields = {
  model: "text", instructions: "text", thinkingLevel: "text", language: "text", builtins: "list",
  handoffTools: "list", builtinTools: "list", skills: "list", tools: "json", mcpServers: "json", approvalRequired: "list",
  toolIdentity: "json", queue: "json", dreaming: "json", compactThresholdTokens: "integer",
  compactOnIdle: "json", history: "json", browser: "json", search: "json", webProviders: "json",
  webTools: "json", workspace: "json", sandbox: "json", network: "json", memoryStores: "json",
  historyStores: "json", delegateRoster: "json", delegate: "json", workflowRoster: "json",
  verify: "json", credentials: "json", githubRepos: "json", runLimits: "json", spendLimitUsd: "number",
  idleTtlSeconds: "integer", repoId: "text", branch: "text", keyScope: "text",
};
const run: Fields = {
  prompt: "text", wait: "boolean", idempotencyKey: "text", traceparent: "text", actor: "text", spendLimitUsd: "number",
  outputSchema: "json", files: "json", maxSteps: "integer",
};
const workflow: Fields = {
  code: "text", input: "json", wait: "boolean", budgetUsd: "number", idempotencyKey: "text", name: "text",
  description: "text", phases: "json", timeoutSeconds: "number", maxChildren: "integer", actor: "text", notify: "json",
};
const workflowAliases: Fields = { validateOnly: "boolean", requestId: "text" };
const entry: Fields = { ...workflow, repo: "text", credential: "text", model: "text", waitSeconds: "integer" };
const page: Fields = { limit: "integer", cursor: "text" };
const range: Fields = { since: "text", until: "text", limit: "integer" };
const goal: Fields = { goal: "text", goalHit: "boolean" };
const admission: Fields = { ...range, session: "text", actor: "text", origin: "text", kind: "text" };
const filters: Fields = {
  session: "text", agent: "text", agentId: "text", agentSlug: "text", status: "text", handedOff: "boolean", model: "text",
  actor: "text", userId: "text", personId: "text", personFirstSeenSince: "text", personFirstSeenUntil: "text",
  tool: "text", errorCode: "text", errorLayer: "text", errorCategory: "text", configHash: "text", ...range, ...goal,
};
const calls: Fields = { responseOffset: "integer" };
const detail: Fields = { ...calls, include: "text" };
const artifacts: Fields = { kind: "text", branch: "text", base: "text", mountPath: "text", offset: "integer", limit: "integer" };
const context: Fields = { summary: "text", keepLast: "integer" };
export const fields: Partial<Record<string, Fields>> = {
  get_slot_history: { since: "text", until: "text", bucketMs: "integer", groupBy: "text", agent: "text", cursor: "text" },
  list_models: { ...page, provider: "text", available: "boolean", include: "text", q: "text", reasoning: "boolean", detail: "boolean", keyScope: "text" },
  get_model: { keyScope: "text" },
  get_billing: { ...page, detail: "boolean" },
  get_usage: { days: "integer", by: "text", session: "text", limit: "integer" },
  list_people: {
    ...page, ...range, ...goal, seen: "text", firstSeenSince: "text", firstSeenUntil: "text",
    lastSeenSince: "text", lastSeenUntil: "text",
  },
  list_goals: { session: "text", enabled: "boolean" },
  list_customer_events: { ...range, ...page, name: "text", actor: "text", personId: "text", session: "text", runId: "text" },
  list_admission_events: { ...admission, cursor: "text", errorCode: "text" },
  summarize_admission: { ...admission, days: "integer", groupBy: "text" },
  query_sql: { sql: "text", limit: "integer", schemaVersion: "text" },
  create_webhook: { url: "text", events: "list", schemaVersion: "text" },
  update_webhook: { url: "text", events: "list", enabled: "boolean" },
  put_credential: { awsRoleArn: "text", envName: "text", allowedHosts: "list", description: "text", metadata: "json" },
  create_agent: { slug: "text", name: "text", secretsFrom: "text", ...defaults },
  update_agent: { name: "text", secretsFrom: "text", ...defaults },
  replace_agent: { name: "text", secretsFrom: "text", ...defaults },
  create_session: { key: "text", agent: "text", idempotencyKey: "text", traceparent: "text", prompt: "text", ...defaults },
  list_sessions: {
    ...page, agent: "text", state: "text", includeSystem: "boolean", modelDiffers: "boolean", order: "text", prefix: "text",
    channel: "text", personId: "text", person: "text", email: "text",
  },
  delete_session: { keepRepo: "boolean" },
  reset_session_models: { ids: "list", modelDiffers: "boolean", agent: "text", dryRun: "boolean", cursor: "text" },
  update_session_config: {
    instructions: "text", systemPrompt: "text", tools: "json", mcpServers: "json", builtins: "list",
    builtinTools: "list", skills: "list", approvalRequired: "list", sandbox: "json",
  },
  update_session_model: { model: "text", expectedModel: "text", keyScope: "text" },
  update_session_spend_limit: { spendLimitUsd: "number", expectedSpendLimitUsd: "number" },
  upload_files: { files: "json" },
  send_message: run, start_run: run,
  get_session_run: { ...detail, by: "text" }, get_run: detail,
  list_calls: calls, list_session_calls: calls,
  get_run_artifacts: artifacts, get_session_run_artifacts: artifacts,
  get_replay: { results: "boolean", resultsLimit: "integer", resultsCursor: "text" },
  replay_run: { tools: "text", turn: "integer", atSeq: "integer", overrides: "json", trials: "integer", budget: "json" },
  abort_session: { keepQueued: "boolean", supersedeInputs: "boolean" },
  list_events: { runId: "text", after: "sequence" },
  get_history: { after: "integer", before: "sequence", limit: "integer" },
  import_history: { messages: "json", append: "boolean", compaction: "json" },
  compact_session: context, reset_context: context,
  fork_session: { key: "text", atSeq: "integer", atCommit: "text", forkRepo: "boolean", instructions: "text" },
  answer_input: { approved: "boolean", answer: "answer", wait: "boolean", message: "text", actor: "text", traceparent: "text" },
  start_workflow: { ...workflow, ...workflowAliases, pauseOnBudget: "boolean", spendLimitUsd: "number" },
  list_workflows: { limit: "integer", status: "text", cursor: "text" },
  resume_workflow: { budgetUsd: "number" },
  start_workflow_entry: { ...entry, ...workflowAliases }, validate_workflow: entry,
  get_workflow_entry: { cursor: "integer", waitSeconds: "integer" },
  create_schedule: {
    prompt: "text", workflow: "json", intervalSeconds: "integer", cron: "text", runAt: "answer",
    timeZone: "text", enabled: "boolean",
  },
  run_stateless: { input: "text", instructions: "text", model: "text", images: "json", tools: "json", outputSchema: "json" },
  list_issues: {
    ...page, ...range, agent: "text", session: "text", personId: "text", actor: "text", state: "text",
    layer: "text", category: "text", tool: "text", model: "text", recovered: "text", offset: "integer",
  },
  update_issue: { state: "text" },
  list_runs: { ...filters, cursor: "text" },
  summarize_runs: { ...filters, groupBy: "text", days: "integer" },
};
